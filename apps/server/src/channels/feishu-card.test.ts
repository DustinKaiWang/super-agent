import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFeishuMarkdownCardV2,
  buildFeishuMarkdownElements,
  buildFeishuQueueButtons,
  buildFeishuQueueCanceledCard,
  buildFeishuQueuedCard,
  buildUsageSummaryCard,
  extractConfirmDirective,
  FEISHU_QUEUE_ACTION_CANCEL,
  FEISHU_QUEUE_ACTION_INTERRUPT,
  FEISHU_THINKING_STATUS_MARKDOWN,
  FEISHU_USAGE_ACTION_RANGE,
  FeishuCardStreamSession,
  formatFeishuDuration,
  formatFeishuProgressStatus,
  formatFeishuQueuedStatusMarkdown,
  formatFeishuTokenCount,
  formatFeishuTraceTitle,
  formatFeishuTurnUsageFootnote,
  normalizeFeishuMarkdownBlockquotes,
  resolveFeishuCardWidthMode,
  splitFeishuCardMarkdown,
  stripFeishuLocalFileLinks,
  type FeishuCardKitClientLike,
  type FeishuCardKitCreatePayload,
  type FeishuCardKitElementContentPayload,
  type FeishuCardKitSettingsPayload,
  type FeishuCardKitUpdatePayload,
} from './feishu-card.js';
import type { IMCardButton } from './types.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

function parseCard(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

/* ============================================================
   resolveFeishuCardWidthMode
   ============================================================ */

test('resolveFeishuCardWidthMode: short plain text -> compact', () => {
  assert.equal(resolveFeishuCardWidthMode('你好'), 'compact');
  assert.equal(resolveFeishuCardWidthMode('第一行\n第二行\n第三行'), 'compact');
});

test('resolveFeishuCardWidthMode: regular replies -> default', () => {
  assert.equal(resolveFeishuCardWidthMode('a'.repeat(161)), 'default');
  assert.equal(resolveFeishuCardWidthMode('1\n2\n3\n4'), 'default');
  assert.equal(resolveFeishuCardWidthMode('短文本', { hasButtons: true }), 'default');
});

test('resolveFeishuCardWidthMode: fenced code and tables -> fill', () => {
  assert.equal(resolveFeishuCardWidthMode('示例：\n```ts\nconst a = 1;\n```'), 'fill');
  assert.equal(
    resolveFeishuCardWidthMode('| A | B |\n| --- | --- |\n| 1 | 2 |'),
    'fill',
  );
});

test('resolveFeishuCardWidthMode: explicit override wins', () => {
  assert.equal(resolveFeishuCardWidthMode('你好', { widthMode: 'fill' }), 'fill');
  assert.equal(resolveFeishuCardWidthMode('```ts\nx\n```', 'compact'), 'compact');
});

/* ============================================================
   buildFeishuMarkdownCardV2
   ============================================================ */

test('buildFeishuMarkdownCardV2: restrained header and width mode', () => {
  const plain = buildFeishuMarkdownCardV2('好的，已完成。');
  assert.equal(plain.schema, '2.0');
  assert.equal((plain.config as Record<string, unknown>).width_mode, 'compact');
  assert.equal(plain.header, undefined);

  const titled = buildFeishuMarkdownCardV2('好的，已完成。', { title: '助手回复' });
  const header = titled.header as Record<string, unknown>;
  assert.equal(header.template, 'default');
  assert.deepEqual(header.title, { tag: 'plain_text', content: '助手回复' });
});

test('buildFeishuMarkdownCardV2: status tag and subtitle', () => {
  const card = buildFeishuMarkdownCardV2('结果如下', {
    title: '任务结果',
    subtitle: '耗时 12s',
    statusTag: '错误',
  });
  const header = card.header as Record<string, unknown>;
  assert.equal(header.subtitle && (header.subtitle as Record<string, unknown>).content, '耗时 12s');
  const tags = header.text_tag_list as Array<Record<string, unknown>>;
  assert.equal(tags.length, 1);
  assert.equal(tags[0]?.tag, 'text_tag');
  assert.deepEqual(tags[0]?.text, { tag: 'plain_text', content: '错误' });
  assert.equal(tags[0]?.color, 'red');
});

test('buildFeishuMarkdownCardV2: transcript banner renders before body', () => {
  const card = buildFeishuMarkdownCardV2('收到任务', {
    transcript: '帮我 整理\n今天的日报',
  });
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 2);
  assert.equal(elements[0]?.tag, 'markdown');
  assert.match(String(elements[0]?.content), /^> 🎙️ 语音转写：“帮我 整理 今天的日报”$/);
  assert.equal(elements[1]?.content, '收到任务');
});

test('buildFeishuMarkdownCardV2: short code stays inline, long code collapses', () => {
  const shortMarkdown = '看这里：\n```ts\nconst a = 1;\n```';
  const shortCard = buildFeishuMarkdownCardV2(shortMarkdown);
  const shortElements = (shortCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(shortElements.length, 1);
  assert.equal(shortElements[0]?.tag, 'markdown');
  assert.equal(shortElements[0]?.content, shortMarkdown);

  const codeLines = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n');
  const longMarkdown = `说明文字\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\n结尾文字`;
  const longCard = buildFeishuMarkdownCardV2(longMarkdown);
  const longElements = (longCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(longElements.length, 3);
  assert.equal(longElements[0]?.tag, 'markdown');
  assert.equal(longElements[0]?.content, '说明文字\n');
  assert.equal(longElements[1]?.tag, 'collapsible_panel');
  assert.equal(longElements[1]?.expanded, false);
  const panelHeader = longElements[1]?.header as { title: Record<string, unknown> };
  assert.equal(panelHeader.title.content, '代码片段 · ts (30 行)');
  const panelElements = longElements[1]?.elements as Array<Record<string, unknown>>;
  assert.equal(panelElements[0]?.tag, 'markdown');
  assert.match(String(panelElements[0]?.content), /^```ts\nconst line0 = 0;/);
  assert.match(String(panelElements[0]?.content), /\n```$/);
  assert.equal(longElements[2]?.tag, 'markdown');
  assert.equal(longElements[2]?.content, '\n结尾文字');
  assert.equal((longCard.config as Record<string, unknown>).width_mode, 'fill');
});

test('buildFeishuMarkdownElements: long block by char count also collapses', () => {
  const longLine = 'x'.repeat(900);
  const elements = buildFeishuMarkdownElements(`\`\`\`text\n${longLine}\n\`\`\``);
  assert.equal(elements.length, 1);
  assert.equal(elements[0]?.tag, 'collapsible_panel');
  const header = elements[0]?.header as { title: Record<string, unknown> };
  assert.equal(header.title.content, '代码片段 · text (1 行)');
});

test('buildFeishuMarkdownCardV2: buttons carry normalized key and choice', () => {
  const buttons: IMCardButton[] = [
    {
      key: 'A',
      label: '选 A（推荐）',
      replyText: 'a',
      primary: true,
      value: { action: 'decision', key: 'A', replyText: 'a' },
    },
    {
      key: 'B',
      label: '选 B',
      replyText: 'b',
      value: { action: 'decision', choice: 'b' },
    },
  ];
  const card = buildFeishuMarkdownCardV2('请选择', { buttons });
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const row = elements[elements.length - 1] as {
    tag: string;
    columns: Array<{ elements: Array<Record<string, unknown>> }>;
  };
  assert.equal(row.tag, 'column_set');
  assert.equal(row.columns.length, 2);

  const first = row.columns[0]?.elements[0] as Record<string, unknown>;
  assert.equal(first.type, 'primary');
  const firstValue = ((first.behaviors as Array<Record<string, unknown>>)[0]?.value ??
    {}) as Record<string, string>;
  assert.deepEqual(firstValue, {
    action: 'decision',
    key: 'A',
    choice: 'a',
    replyText: 'a',
  });

  const second = row.columns[1]?.elements[0] as Record<string, unknown>;
  const secondValue = ((second.behaviors as Array<Record<string, unknown>>)[0]?.value ??
    {}) as Record<string, string>;
  assert.equal(secondValue.key, 'B');
  assert.equal(secondValue.choice, 'b');
  assert.equal(secondValue.replyText, 'b');

  // Buttons prevent compact mode.
  assert.equal((card.config as Record<string, unknown>).width_mode, 'default');
});

test('buildFeishuMarkdownCardV2: numeric decision buttons keep replyText 1-4 and primary style', () => {
  const buttons: IMCardButton[] = [
    {
      key: '1',
      label: '选 1（推荐）',
      replyText: '1',
      primary: true,
      value: { action: 'decision', key: '1', choice: '1', replyText: '1' },
    },
    {
      key: '2',
      label: '选 2',
      replyText: '2',
      value: { action: 'decision', key: '2', choice: '2', replyText: '2' },
    },
  ];
  const card = buildFeishuMarkdownCardV2('请选择', { buttons });
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const row = elements[elements.length - 1] as {
    tag: string;
    columns: Array<{ elements: Array<Record<string, unknown>> }>;
  };
  assert.equal(row.tag, 'column_set');
  assert.equal(row.columns.length, 2);

  const first = row.columns[0]?.elements[0] as Record<string, unknown>;
  assert.equal(first.type, 'primary');
  assert.deepEqual(first.text, { tag: 'plain_text', content: '选 1（推荐）' });
  assert.deepEqual((first.behaviors as Array<Record<string, unknown>>)[0]?.value, {
    action: 'decision',
    key: '1',
    choice: '1',
    replyText: '1',
  });

  const second = row.columns[1]?.elements[0] as Record<string, unknown>;
  assert.equal(second.type, 'default');
  assert.deepEqual(second.text, { tag: 'plain_text', content: '选 2' });
  assert.deepEqual((second.behaviors as Array<Record<string, unknown>>)[0]?.value, {
    action: 'decision',
    key: '2',
    choice: '2',
    replyText: '2',
  });
});

/* ============================================================
   extractConfirmDirective
   ============================================================ */

test('extractConfirmDirective: custom labels', () => {
  const result = extractConfirmDirective('准备继续执行？\n[[confirm:继续|取消]]');
  assert.equal(result.matched, true);
  assert.equal(result.text, '准备继续执行？');
  assert.equal(result.buttons.length, 2);
  assert.equal(result.buttons[0]?.label, '继续');
  assert.equal(result.buttons[0]?.primary, true);
  assert.equal(result.buttons[0]?.value.key, 'confirm');
  assert.equal(result.buttons[0]?.value.choice, '继续');
  assert.equal(result.buttons[1]?.label, '取消');
  assert.equal(result.buttons[1]?.primary, false);
  assert.equal(result.buttons[1]?.value.key, 'cancel');
  assert.equal(result.buttons[1]?.value.choice, '取消');
});

test('extractConfirmDirective: default labels', () => {
  const withMarker = extractConfirmDirective('确认提交？[[confirm]]');
  assert.equal(withMarker.matched, true);
  assert.deepEqual(
    withMarker.buttons.map((button) => button.label),
    ['确认', '取消'],
  );
  assert.deepEqual(withMarker.buttons[0]?.value, {
    action: 'confirm',
    key: 'confirm',
    choice: '确认',
    replyText: '确认',
  });
  assert.equal(withMarker.text, '确认提交？');
});

test('extractConfirmDirective: no directive leaves text untouched', () => {
  const text = '普通回复 [[other:x]]';
  const result = extractConfirmDirective(text);
  assert.equal(result.matched, false);
  assert.equal(result.text, text);
  assert.deepEqual(result.buttons, []);
});

test('extractConfirmDirective: inline code example is not parsed or hollowed out', () => {
  const text = '指令示例：`[[confirm:确认转交|取消]]`。';
  const result = extractConfirmDirective(text);
  assert.equal(result.matched, false);
  assert.equal(result.text, text);
  assert.deepEqual(result.buttons, []);
  assert.ok(result.text.includes('`[[confirm:确认转交|取消]]`'), 'no empty backticks');
});

test('extractConfirmDirective: fenced code blocks are not parsed (``` and ~~~)', () => {
  const backtickFence = [
    '示例：',
    '```md',
    '[[confirm:确认转交|取消]]',
    '```',
    '请按示例书写。',
  ].join('\n');
  const backtickResult = extractConfirmDirective(backtickFence);
  assert.equal(backtickResult.matched, false);
  assert.equal(backtickResult.text, backtickFence);
  assert.deepEqual(backtickResult.buttons, []);

  const tildeFence = [
    '示例：',
    '~~~',
    '[[confirm:确认|取消]]',
    '~~~',
    '结束。',
  ].join('\n');
  const tildeResult = extractConfirmDirective(tildeFence);
  assert.equal(tildeResult.matched, false);
  assert.equal(tildeResult.text, tildeFence);
  assert.deepEqual(tildeResult.buttons, []);
});

test('extractConfirmDirective: inline mention in prose is not parsed', () => {
  const text = '文末写 [[confirm:确认|取消]] 生成按钮';
  const result = extractConfirmDirective(text);
  assert.equal(result.matched, false);
  assert.equal(result.text, text);
  assert.deepEqual(result.buttons, []);
});

test('extractConfirmDirective: standalone directive line extracts buttons', () => {
  const trailing = extractConfirmDirective('准备转交工单？\n  [[confirm:确认转交|取消]]  \n');
  assert.equal(trailing.matched, true);
  assert.equal(trailing.text, '准备转交工单？');
  assert.deepEqual(
    trailing.buttons.map((button) => button.label),
    ['确认转交', '取消'],
  );

  const middle = extractConfirmDirective('第一段\n\n[[confirm:继续]]\n\n第二段');
  assert.equal(middle.matched, true);
  assert.equal(middle.text, '第一段\n\n第二段');
  assert.deepEqual(
    middle.buttons.map((button) => button.label),
    ['继续', '取消'],
  );
});

test('extractConfirmDirective: mixed examples plus trailing real directive keeps examples', () => {
  const text = [
    '文档示例：`[[confirm:确认转交|取消]]`',
    '',
    '```md',
    '[[confirm:继续|取消]]',
    '```',
    '',
    '~~~text',
    '[[confirm:另一组|取消]]',
    '~~~',
    '',
    '确认要执行吗？',
    '[[confirm:确认执行|取消]]',
  ].join('\n');
  const result = extractConfirmDirective(text);
  assert.equal(result.matched, true);
  assert.deepEqual(
    result.buttons.map((button) => button.label),
    ['确认执行', '取消'],
  );
  assert.equal(
    result.text,
    [
      '文档示例：`[[confirm:确认转交|取消]]`',
      '',
      '```md',
      '[[confirm:继续|取消]]',
      '```',
      '',
      '~~~text',
      '[[confirm:另一组|取消]]',
      '~~~',
      '',
      '确认要执行吗？',
    ].join('\n'),
  );
});

/* ============================================================
   splitFeishuCardMarkdown
   ============================================================ */

test('splitFeishuCardMarkdown: short text is unchanged', () => {
  assert.deepEqual(splitFeishuCardMarkdown('短文本'), ['短文本']);
  assert.deepEqual(splitFeishuCardMarkdown(''), ['']);
});

test('splitFeishuCardMarkdown: long text splits under limit', () => {
  const paragraph = Array.from({ length: 80 }, (_, i) => `第 ${i} 行内容，用于测试长消息分段。`).join(
    '\n',
  );
  const chunks = splitFeishuCardMarkdown(paragraph, 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 200, `chunk length ${chunk.length} exceeds limit`);
  }
  const rejoined = chunks.join('\n');
  for (let i = 0; i < 80; i += 1) {
    assert.ok(rejoined.includes(`第 ${i} 行内容`));
  }
});

test('splitFeishuCardMarkdown: keeps fenced code blocks balanced across chunks', () => {
  const codeLines = Array.from({ length: 60 }, (_, i) => `const value_${i} = ${i};`).join('\n');
  const markdown = `开头说明\n\`\`\`ts\n${codeLines}\n\`\`\`\n结尾说明`;
  const chunks = splitFeishuCardMarkdown(markdown, 240);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 240, `chunk length ${chunk.length} exceeds limit`);
    const fences = (chunk.match(/```/g) ?? []).length;
    assert.equal(fences % 2, 0, `chunk has unbalanced fences:\n${chunk}`);
  }
  for (const line of codeLines.split('\n')) {
    assert.ok(chunks.some((chunk) => chunk.includes(line)), `missing code line: ${line}`);
  }
});

/* ============================================================
   FeishuCardStreamSession
   ============================================================ */

interface CardKitMockOptions {
  createError?: Error;
  createCode?: number;
  contentError?: Error;
  contentDelayMs?: number;
}

function makeCardKitMock(opts: CardKitMockOptions = {}) {
  const createCalls: FeishuCardKitCreatePayload[] = [];
  const contentCalls: FeishuCardKitElementContentPayload[] = [];
  const settingsCalls: FeishuCardKitSettingsPayload[] = [];
  const updateCalls: FeishuCardKitUpdatePayload[] = [];
  const order: string[] = [];
  let activeContent = 0;
  let maxConcurrentContent = 0;

  const client: FeishuCardKitClientLike = {
    cardkit: {
      v1: {
        card: {
          create: async (payload) => {
            createCalls.push(payload);
            order.push('create');
            if (opts.createError) throw opts.createError;
            if (opts.createCode) return { code: opts.createCode, msg: 'create_failed' };
            return { code: 0, data: { card_id: 'card_1' } };
          },
          settings: async (payload) => {
            settingsCalls.push(payload);
            order.push('settings');
            return { code: 0, data: {} };
          },
          update: async (payload) => {
            updateCalls.push(payload);
            order.push('update');
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async (payload) => {
            contentCalls.push(payload);
            order.push(`content:${payload.data.sequence}`);
            activeContent += 1;
            maxConcurrentContent = Math.max(maxConcurrentContent, activeContent);
            try {
              if (opts.contentDelayMs) await sleep(opts.contentDelayMs);
              if (opts.contentError) throw opts.contentError;
              return { code: 0, data: {} };
            } finally {
              activeContent -= 1;
            }
          },
        },
      },
    },
  };

  return {
    client,
    createCalls,
    contentCalls,
    settingsCalls,
    updateCalls,
    order,
    getMaxConcurrentContent: () => maxConcurrentContent,
  };
}

test('FeishuCardStreamSession: full CardKit streaming lifecycle', async () => {
  const mock = makeCardKitMock({ contentDelayMs: 5 });
  const sentCardIds: string[] = [];
  const fallbackSends: Array<Record<string, unknown>> = [];
  const fallbackPatches: Array<{ messageId: string; card: Record<string, unknown> }> = [];

  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 20,
    title: '助手',
    sendCardById: async (cardId) => {
      sentCardIds.push(cardId);
      return 'om_1';
    },
    sendFallbackCard: async (card) => {
      fallbackSends.push(card);
      return 'om_fb';
    },
    patchFallbackCard: async (messageId, card) => {
      fallbackPatches.push({ messageId, card });
    },
  });

  const messageId = await session.start('思考中');
  assert.equal(messageId, 'om_1');
  assert.deepEqual(sentCardIds, ['card_1']);
  assert.equal(mock.createCalls.length, 1);
  assert.equal(mock.createCalls[0]?.data.type, 'card_json');
  const initialCard = parseCard(mock.createCalls[0]?.data.data ?? '{}');
  assert.equal(initialCard.header, undefined, 'streaming initial card must be headerless');
  const initialConfig = initialCard.config as Record<string, unknown>;
  assert.equal(initialConfig.streaming_mode, true);
  assert.deepEqual(initialConfig.streaming_config, {
    print_frequency_ms: { default: 70 },
    print_step: { default: 2 },
    print_strategy: 'fast',
  });
  const initialElements = (initialCard.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.equal(initialElements[0]?.element_id, 'stream_md');
  assert.equal(initialElements[0]?.tag, 'markdown');

  // Rapid deltas are throttled + merged (latest wins).
  session.pushDelta('第一段');
  session.pushDelta('第一段，第二段');
  session.pushDelta('第一段，第二段，第三段');
  await waitFor(() => mock.contentCalls.length >= 1);
  await sleep(35);
  assert.equal(mock.contentCalls.length, 1);
  assert.equal(mock.contentCalls[0]?.path.card_id, 'card_1');
  assert.equal(mock.contentCalls[0]?.path.element_id, 'stream_md');
  assert.equal(mock.contentCalls[0]?.data.content, '第一段，第二段，第三段');

  const buttons: IMCardButton[] = [
    {
      key: 'confirm',
      label: '确认',
      replyText: '确认',
      primary: true,
      value: { action: 'confirm', key: 'confirm', choice: '确认' },
    },
  ];

  await session.finish('最终结果\n```ts\nconst a = 1;\n```', {
    title: '完成',
    statusTag: '已完成',
    transcript: '语音内容',
    buttons,
  });

  // Tail push -> settings -> update, with strictly increasing sequences.
  const sequences: number[] = [
    ...mock.contentCalls.map((call) => call.data.sequence),
    ...mock.settingsCalls.map((call) => call.data.sequence),
    ...mock.updateCalls.map((call) => call.data.sequence),
  ];
  assert.equal(mock.contentCalls.length, 2);
  assert.equal(mock.contentCalls[1]?.data.content, '最终结果\n```ts\nconst a = 1;\n```');
  assert.equal(mock.settingsCalls.length, 1);
  assert.equal(mock.updateCalls.length, 1);
  assert.deepEqual(sequences, [1, 2, 3, 4]);
  for (let i = 1; i < sequences.length; i += 1) {
    assert.ok((sequences[i] ?? 0) > (sequences[i - 1] ?? 0));
  }

  const settings = JSON.parse(mock.settingsCalls[0]?.data.settings ?? '{}') as {
    config?: { streaming_mode?: boolean };
  };
  assert.equal(settings.config?.streaming_mode, false);

  assert.equal(mock.updateCalls[0]?.data.card.type, 'card_json');
  const finalCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  assert.equal(finalCard.schema, '2.0');
  const finalHeader = finalCard.header as Record<string, unknown>;
  assert.equal(finalHeader.template, 'default');
  const finalTags = finalHeader.text_tag_list as Array<Record<string, unknown>>;
  assert.equal((finalTags[0]?.text as Record<string, unknown>)?.content, '已完成');
  const finalElements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.match(String(finalElements[0]?.content), /语音转写/);
  const buttonRow = finalElements[finalElements.length - 1] as {
    tag: string;
    columns: Array<{ elements: Array<Record<string, unknown>> }>;
  };
  assert.equal(buttonRow.tag, 'column_set');
  const buttonValue = (
    (buttonRow.columns[0]?.elements[0]?.behaviors as Array<Record<string, unknown>>)[0]
      ?.value ?? {}
  ) as Record<string, string>;
  assert.equal(buttonValue.key, 'confirm');
  assert.equal(buttonValue.choice, '确认');

  assert.equal(fallbackSends.length, 0);
  assert.equal(fallbackPatches.length, 0);
  assert.equal(session.isDegraded(), false);
  assert.equal(mock.getMaxConcurrentContent(), 1);
  // Ordering: no settings/update before final content.
  assert.deepEqual(mock.order, ['create', 'content:1', 'content:2', 'settings', 'update']);
});

test('FeishuCardStreamSession: finish flushes tail even with no timed delta', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 500,
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start('');
  session.pushDelta('快速尾文本');
  // Immediately finish before throttle fires.
  await session.finish('快速尾文本');

  assert.equal(mock.contentCalls.length, 1);
  assert.equal(mock.contentCalls[0]?.data.content, '快速尾文本');
  assert.deepEqual(
    [...mock.contentCalls, ...mock.settingsCalls, ...mock.updateCalls].map(
      (call) => call.data.sequence,
    ),
    [1, 2, 3],
  );
});

test('FeishuCardStreamSession: falls back to send/patch when card.create fails', async () => {
  const mock = makeCardKitMock({ createError: new Error('permission denied') });
  const fallbackSends: Array<Record<string, unknown>> = [];
  const fallbackPatches: Array<{ messageId: string; card: Record<string, unknown> }> = [];

  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 15,
    onLog: () => {},
    sendCardById: async () => 'om_should_not_be_used',
    sendFallbackCard: async (card) => {
      fallbackSends.push(card);
      return 'om_fb_1';
    },
    patchFallbackCard: async (messageId, card) => {
      fallbackPatches.push({ messageId, card });
    },
  });

  const messageId = await session.start('开始');
  assert.equal(messageId, 'om_fb_1');
  assert.equal(session.isDegraded(), true);
  assert.equal(session.getMode(), 'fallback');
  assert.equal(fallbackSends.length, 1);
  const initialCard = fallbackSends[0] as {
    schema?: string;
    header?: unknown;
    body?: { elements?: Array<{ content?: string }> };
  };
  assert.equal(initialCard.schema, '2.0');
  assert.equal(initialCard.header, undefined, 'degraded streaming initial card stays headerless');

  session.pushDelta('增量一');
  await waitFor(() => fallbackPatches.length >= 1);
  assert.equal(fallbackPatches[0]?.messageId, 'om_fb_1');
  const patchedBody = fallbackPatches[0]?.card.body as {
    elements: Array<{ content?: string }>;
  };
  assert.equal(patchedBody.elements[0]?.content, '增量一');

  await session.finish('最终内容', { statusTag: '已完成' });
  assert.equal(fallbackSends.length, 1);
  assert.ok(fallbackPatches.length >= 1);
  const finalPatch = fallbackPatches[fallbackPatches.length - 1];
  const finalCard = finalPatch?.card as {
    header?: unknown;
    body?: { elements: Array<{ content?: string }> };
  };
  assert.equal(finalPatch?.messageId, 'om_fb_1');
  assert.equal(finalCard.header, undefined);
  assert.equal(finalCard.body?.elements[0]?.content, '最终内容');
});

test('FeishuCardStreamSession: falls back when cardElement.content fails', async () => {
  const mock = makeCardKitMock({ contentError: new Error('cardkit content rejected') });
  const fallbackSends: Array<Record<string, unknown>> = [];
  const fallbackPatches: Array<{ messageId: string; card: Record<string, unknown> }> = [];

  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 10,
    onLog: () => {},
    sendCardById: async () => null,
    sendFallbackCard: async (card) => {
      fallbackSends.push(card);
      return 'om_fb_2';
    },
    patchFallbackCard: async (messageId, card) => {
      fallbackPatches.push({ messageId, card });
    },
  });

  await session.start('开始');
  session.pushDelta('第一段');
  await waitFor(() => fallbackSends.length >= 1);
  assert.equal(session.isDegraded(), true);
  assert.equal(session.getMode(), 'fallback');
  const sentBody = fallbackSends[0]?.body as { elements: Array<{ content?: string }> };
  assert.equal(sentBody.elements[0]?.content, '第一段');

  session.pushDelta('第二段');
  await waitFor(() => fallbackPatches.length >= 1);
  assert.equal(fallbackPatches[0]?.messageId, 'om_fb_2');

  await session.finish('最终内容');
  const lastPatch = fallbackPatches[fallbackPatches.length - 1];
  const finalBody = lastPatch?.card.body as { elements: Array<{ content?: string }> };
  assert.equal(lastPatch?.messageId, 'om_fb_2');
  assert.equal(finalBody.elements[0]?.content, '最终内容');
  assert.equal(mock.settingsCalls.length, 0);
  assert.equal(mock.updateCalls.length, 0);
});

test('FeishuCardStreamSession: missing cardkit methods degrade without throwing', async () => {
  const fallbackSends: Array<Record<string, unknown>> = [];
  const fallbackPatches: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  const session = new FeishuCardStreamSession({
    client: {},
    throttleMs: 10,
    onLog: () => {},
    sendCardById: async () => 'om_never',
    sendFallbackCard: async (card) => {
      fallbackSends.push(card);
      return 'om_fb_3';
    },
    patchFallbackCard: async (messageId, card) => {
      fallbackPatches.push({ messageId, card });
    },
  });

  await session.start('开始');
  assert.equal(session.isDegraded(), true);
  assert.equal(fallbackSends.length, 1);
  await session.finish('完成');
  assert.equal(fallbackPatches.length, 1);
  assert.equal(fallbackPatches[0]?.messageId, 'om_fb_3');
});

test('FeishuCardStreamSession: abort closes streaming mode and writes error card', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 10,
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start('开始');
  session.pushDelta('中间态');
  await session.abort('生成已中断');

  assert.equal(mock.settingsCalls.length, 1);
  const settings = JSON.parse(mock.settingsCalls[0]?.data.settings ?? '{}') as {
    config?: { streaming_mode?: boolean };
  };
  assert.equal(settings.config?.streaming_mode, false);
  assert.equal(mock.updateCalls.length, 1);
  const errorCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  const header = errorCard.header as Record<string, unknown>;
  assert.equal(header.template, 'red');
  const tags = header.text_tag_list as Array<Record<string, unknown>>;
  assert.equal((tags[0]?.text as Record<string, unknown>)?.content, '错误');
  const elements = (errorCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements[0]?.content, '生成已中断');
  const sequences = [
    ...mock.settingsCalls.map((call) => call.data.sequence),
    ...mock.updateCalls.map((call) => call.data.sequence),
  ];
  assert.ok((sequences[0] ?? 0) >= 1);
  assert.ok((sequences[1] ?? 0) > (sequences[0] ?? 0));
});

/* ============================================================
   Feishu Card 2.0 experience upgrade (de-ticket / trace / footnote)
   ============================================================ */

test('buildFeishuMarkdownCardV2: regular completed reply drops header and green status tag', () => {
  const generated = buildFeishuMarkdownCardV2('好的，已完成。', {
    title: '鹈鹕助理 · 回复',
    statusTag: '已完成',
  });
  assert.equal(generated.header, undefined);

  const statusOnly = buildFeishuMarkdownCardV2('好的，已完成。', { statusTag: '已完成' });
  assert.equal(statusOnly.header, undefined);

  const projectReply = buildFeishuMarkdownCardV2('好的，已完成。', {
    title: '演示项目 · 回复',
    statusTag: '已完成',
  });
  assert.equal(projectReply.header, undefined);
});

test('buildFeishuMarkdownCardV2: in-progress cards are headerless while error cards keep compact header/status', () => {
  const inProgress = buildFeishuMarkdownCardV2('生成中', {
    title: '鹈鹕助理 · 生成中',
    statusTag: '处理中',
  });
  assert.equal(inProgress.header, undefined);
  assert.equal(
    buildFeishuMarkdownCardV2(FEISHU_THINKING_STATUS_MARKDOWN, {
      title: '鹈鹕助理 · 生成中',
      statusTag: '处理中',
    }).header,
    undefined,
  );
  assert.equal(
    buildFeishuMarkdownCardV2('生成中', { statusTag: '处理中' }).header,
    undefined,
  );

  const error = buildFeishuMarkdownCardV2('生成已中断', {
    title: '鹈鹕助理 · 执行出错',
    statusTag: '错误',
    template: 'red',
  });
  const errorHeader = error.header as Record<string, unknown>;
  assert.equal(errorHeader.template, 'red');
  assert.equal(
    ((errorHeader.text_tag_list as Array<Record<string, unknown>>)[0]?.text as Record<
      string,
      unknown
    >)?.content,
    '错误',
  );

  const warning = buildFeishuMarkdownCardV2('需要巡视确认', {
    title: '巡视预警',
    statusTag: '警告',
    template: 'orange',
  });
  assert.equal((warning.header as Record<string, unknown>).template, 'orange');

  const explicit = buildFeishuMarkdownCardV2('任务结果', {
    title: '任务结果',
    statusTag: '已完成',
  });
  const explicitHeader = explicit.header as Record<string, unknown>;
  assert.deepEqual(explicitHeader.title, { tag: 'plain_text', content: '任务结果' });
  const tags = explicitHeader.text_tag_list as Array<Record<string, unknown>>;
  assert.equal((tags[0]?.text as Record<string, unknown>)?.content, '已完成');
  assert.equal(tags[0]?.color, 'green');
});

test('buildFeishuMarkdownCardV2: folded trace panel sits between body, footnote and buttons', () => {
  const buttons: IMCardButton[] = [
    {
      key: 'A',
      label: '选 A',
      replyText: 'a',
      primary: true,
      value: { kind: 'decision', choice: 'A', replyText: 'a' },
    },
  ];
  const card = buildFeishuMarkdownCardV2('方案已经完成。', {
    traceSteps: ['调用工具：read_file', '调用工具：edit_file'],
    toolCallCount: 2,
    durationMs: 6200,
    footnote: 'Commander · super-agent (dev) · 6.2s',
    buttons,
  });
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const panelIndex = elements.findIndex((element) => element.tag === 'collapsible_panel');
  const footnoteIndex = elements.findIndex(
    (element) =>
      element.tag === 'markdown' && String(element.content).includes('Commander · super-agent'),
  );
  const buttonIndex = elements.findIndex((element) => element.tag === 'column_set');

  assert.ok(panelIndex > 0, 'trace panel must sit below the body');
  assert.ok(footnoteIndex > panelIndex, 'footnote must sit below the trace panel');
  assert.ok(buttonIndex > footnoteIndex, 'buttons must sit below the footnote');

  const panel = elements[panelIndex]!;
  assert.equal(panel.expanded, false);
  const panelHeader = panel.header as { title: Record<string, unknown> };
  assert.equal(panelHeader.title.content, '处理轨迹 · 2 次工具调用 · 6.2s');
  const panelElements = panel.elements as Array<Record<string, unknown>>;
  assert.equal(panelElements[0]?.tag, 'markdown');
  assert.equal(
    panelElements[0]?.content,
    '- 调用工具：read_file\n- 调用工具：edit_file',
  );

  const footnote = elements[footnoteIndex]!;
  assert.equal(footnote.text_size, 'notation');
  assert.match(String(footnote.content), /Commander · super-agent \(dev\) · 6\.2s/);
  assert.ok(!JSON.stringify(card).includes('undefined'));
  assert.ok(!JSON.stringify(card).includes('NaN'));
});

test('buildFeishuMarkdownCardV2: no trace steps means no collapsible_panel', () => {
  const plain = buildFeishuMarkdownCardV2('秒回。', {
    durationMs: 1200,
    footnote: 'Commander · project · 1.2s',
  });
  const elements = (plain.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.ok(!elements.some((element) => element.tag === 'collapsible_panel'));

  const emptySteps = buildFeishuMarkdownCardV2('秒回。', { traceSteps: [], steps: [] });
  assert.ok(
    !(emptySteps.body as { elements: Array<Record<string, unknown>> }).elements.some(
      (element) => element.tag === 'collapsible_panel',
    ),
  );
});

test('trace panel titles and durations handle missing tool counts / durations', () => {
  assert.equal(formatFeishuTraceTitle(['a', 'b'], 0, 3100), '处理轨迹 · 2 步 · 3.1s');
  assert.equal(formatFeishuTraceTitle(['a', 'b'], undefined, undefined), '处理轨迹 · 2 步');
  assert.equal(formatFeishuTraceTitle(['a', 'b'], 2, undefined), '处理轨迹 · 2 次工具调用');
  assert.equal(formatFeishuDuration(6200), '6.2s');
  assert.equal(formatFeishuDuration(undefined), '');
  assert.equal(formatFeishuDuration(Number.NaN), '');

  const stepsCard = buildFeishuMarkdownCardV2('完成', {
    steps: ['分析问题', '给出结论'],
    durationMs: 3100,
  });
  const elements = (stepsCard.body as { elements: Array<Record<string, unknown>> }).elements;
  const panel = elements.find((element) => element.tag === 'collapsible_panel');
  const panelHeader = panel?.header as { title: Record<string, unknown> };
  assert.equal(panelHeader.title.content, '处理轨迹 · 2 步 · 3.1s');

  const noDuration = buildFeishuMarkdownCardV2('完成', {
    traceSteps: ['分析问题', '给出结论'],
  });
  const noDurationPanel = (
    noDuration.body as { elements: Array<Record<string, unknown>> }
  ).elements.find((element) => element.tag === 'collapsible_panel');
  const noDurationHeader = noDurationPanel?.header as { title: Record<string, unknown> };
  assert.equal(noDurationHeader.title.content, '处理轨迹 · 2 步');
});

test('FeishuCardStreamSession: throttled progress updates show realtime steps and finish folds trace', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 20,
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start('');
  session.pushProgress('思考中');
  session.pushProgress('正在调用工具：read_file');
  await waitFor(() => mock.contentCalls.length >= 1);
  await sleep(30);
  assert.equal(mock.contentCalls.length, 1, 'rapid progress updates are throttled + merged');
  assert.equal(
    mock.contentCalls[0]?.data.content,
    "<font color='grey'>正在读取文件…</font>",
  );

  session.pushDelta('正文内容');
  await waitFor(() => mock.contentCalls.length >= 2);
  assert.equal(String(mock.contentCalls[1]?.data.content), '正文内容');
  assert.ok(!String(mock.contentCalls[1]?.data.content).includes('读取文件'));

  await session.finish('最终正文', {
    traceSteps: ['调用工具：read_file'],
    toolCallCount: 1,
    durationMs: 6200,
    footnote: 'Commander · super-agent (dev) · 6.2s',
  });

  const finalCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  assert.equal(finalCard.header, undefined, 'regular completed stream drops the header');
  const elements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements[0]?.tag, 'markdown');
  assert.equal(elements[0]?.content, '最终正文');
  assert.equal(elements[1]?.tag, 'collapsible_panel');
  assert.equal(elements[1]?.expanded, false);
  const panelHeader = elements[1]?.header as { title: Record<string, unknown> };
  assert.equal(panelHeader.title.content, '处理轨迹 · 1 次工具调用 · 6.2s');
  assert.equal(elements[2]?.tag, 'markdown');
  assert.match(String(elements[2]?.content), /Commander · super-agent \(dev\) · 6\.2s/);
});

test('formatFeishuProgressStatus maps tools/stages to concise grey chinese status lines', () => {
  assert.equal(
    formatFeishuProgressStatus('list_projects_metadata'),
    "<font color='grey'>正在查看项目列表…</font>",
  );
  assert.equal(
    formatFeishuProgressStatus('dispatch_operator'),
    "<font color='grey'>正在派发任务…</font>",
  );
  assert.equal(
    formatFeishuProgressStatus('正在查看项目列表'),
    "<font color='grey'>正在查看项目列表…</font>",
  );
  assert.equal(
    formatFeishuProgressStatus('正在调用工具：read_file'),
    "<font color='grey'>正在读取文件…</font>",
  );
  assert.equal(
    formatFeishuProgressStatus('思考中：读取项目文件'),
    "<font color='grey'>正在读取项目文件…</font>",
  );
  assert.equal(
    formatFeishuProgressStatus("<font color='grey'>正在查看项目列表…</font>"),
    "<font color='grey'>正在查看项目列表…</font>",
    'already-grey status stays idempotent',
  );
  assert.equal(formatFeishuProgressStatus(''), '');
});

test('FeishuCardStreamSession: headerless thinking placeholder, throttled grey progress, and real text takeover', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 20,
    title: '鹈鹕助理 · 生成中',
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start(FEISHU_THINKING_STATUS_MARKDOWN);
  const initialCard = parseCard(mock.createCalls[0]?.data.data ?? '{}');
  assert.equal(initialCard.header, undefined, 'waiting card must not carry a header');
  const initialElements = (initialCard.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.equal(initialElements[0]?.content, FEISHU_THINKING_STATUS_MARKDOWN);

  session.pushProgress('正在查看项目列表');
  await waitFor(() => mock.contentCalls.length >= 1);
  assert.equal(
    mock.contentCalls.at(-1)?.data.content,
    "<font color='grey'>正在查看项目列表…</font>",
  );
  await sleep(25);

  // Rapid progress updates are coalesced (latest wins).
  session.pushProgress('dispatch_operator');
  session.pushProgress('read_file');
  await waitFor(() => mock.contentCalls.length >= 2);
  await sleep(25);
  assert.equal(mock.contentCalls.at(-1)?.data.content, "<font color='grey'>正在读取文件…</font>");

  // First real streaming text replaces the grey status in place with no residue.
  session.pushDelta('真实流式正文');
  await waitFor(
    () => mock.contentCalls.at(-1)?.data.content === '真实流式正文',
  );
  const replaced = String(mock.contentCalls.at(-1)?.data.content);
  assert.ok(!replaced.includes('思考中'));
  assert.ok(!replaced.includes('灰色'));
  assert.ok(!replaced.includes('读取文件'));
  assert.ok(!replaced.includes('color'));

  await session.finish('最终结果');
  const finalCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  assert.equal(finalCard.header, undefined);
});

/* ============================================================
   Blockquote normalization for Feishu mobile Card 2.0
   ============================================================ */

test('normalizeFeishuMarkdownBlockquotes: single, multi-line, nested, and empty quotes', () => {
  const markdown = [
    '> 第一行 **加粗** 与 `code`',
    '> 第二行',
    '>> 嵌套 **内容**',
    '> > 另一层嵌套',
    '>',
    '>   ',
  ].join('\n');
  assert.equal(
    normalizeFeishuMarkdownBlockquotes(markdown),
    [
      "<font color='grey'>▎</font> 第一行 **加粗** 与 `code`",
      "<font color='grey'>▎</font> 第二行",
      "<font color='grey'>▎ ▎</font> 嵌套 **内容**",
      "<font color='grey'>▎ ▎</font> 另一层嵌套",
      "<font color='grey'>▎</font>",
      "<font color='grey'>▎</font>",
    ].join('\n'),
  );
});

test('normalizeFeishuMarkdownBlockquotes: fenced code blocks are left untouched', () => {
  const markdown = [
    '> 外面引用',
    '```ts',
    '> const a = 1;',
    '>> const b = 2;',
    '```',
    '~~~',
    '> tilde quoted',
    '~~~',
    '> 结尾引用',
  ].join('\n');
  assert.equal(
    normalizeFeishuMarkdownBlockquotes(markdown),
    [
      "<font color='grey'>▎</font> 外面引用",
      '```ts',
      '> const a = 1;',
      '>> const b = 2;',
      '```',
      '~~~',
      '> tilde quoted',
      '~~~',
      "<font color='grey'>▎</font> 结尾引用",
    ].join('\n'),
  );
});

test('normalizeFeishuMarkdownBlockquotes: ordinary text, arrows, fonts, tables, and list items are untouched', () => {
  const text = [
    'a > b',
    'A -> B',
    "<font color='grey'>已有灰色</font>",
    '| > | 值 |',
    '- > 列表项',
  ].join('\n');
  assert.equal(normalizeFeishuMarkdownBlockquotes(text), text);
});

test('buildFeishuMarkdownCardV2: normalizes blockquotes in body without touching code blocks', () => {
  const markdown = [
    '引言',
    '> 引用 **重点** 与 `code`',
    '```ts',
    '> const untouched = true;',
    '```',
    '> 结尾',
  ].join('\n');
  const card = buildFeishuMarkdownCardV2(markdown);
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1);
  assert.equal(
    elements[0]?.content,
    [
      '引言',
      "<font color='grey'>▎</font> 引用 **重点** 与 `code`",
      '```ts',
      '> const untouched = true;',
      '```',
      "<font color='grey'>▎</font> 结尾",
    ].join('\n'),
  );
});

test('FeishuCardStreamSession: normalizes blockquotes in streaming updates and final card', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 10,
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start('> 开头引用');
  const initialCard = parseCard(mock.createCalls[0]?.data.data ?? '{}');
  const initialElements = (initialCard.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.equal(initialElements[0]?.content, "<font color='grey'>▎</font> 开头引用");

  session.pushDelta('> 增量 **重点**');
  await waitFor(() => mock.contentCalls.length >= 1);
  assert.equal(
    mock.contentCalls[0]?.data.content,
    "<font color='grey'>▎</font> 增量 **重点**",
  );

  await session.finish("> 最终 **结果**\n\n> `code`\n\n```ts\n> code quote\n```");
  const finalCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  const finalElements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(
    finalElements[0]?.content,
    "<font color='grey'>▎</font> 最终 **结果**\n\n<font color='grey'>▎</font> `code`\n\n```ts\n> code quote\n```",
  );
});

/* ============================================================
   Queued status card
   ============================================================ */

test('buildFeishuQueuedCard renders restrained Card 2.0 with position and queue action buttons', () => {
  assert.equal(
    formatFeishuQueuedStatusMarkdown(2),
    "<font color='grey'>已加入队列（第 2 位），等待当前任务完成</font>",
  );
  assert.equal(
    formatFeishuQueuedStatusMarkdown(undefined),
    "<font color='grey'>已加入队列，等待当前任务完成</font>",
  );
  assert.equal(
    formatFeishuQueuedStatusMarkdown(0),
    "<font color='grey'>已加入队列，等待当前任务完成</font>",
  );

  const buttons = buildFeishuQueueButtons({ sessionId: 'sess_1', queueItemId: 'q_1' });
  assert.deepEqual(
    buttons.map((b) => ({
      key: b.key,
      label: b.label,
      primary: Boolean(b.primary),
      value: b.value,
    })),
    [
      {
        key: FEISHU_QUEUE_ACTION_INTERRUPT,
        label: '插队执行',
        primary: true,
        value: { action: FEISHU_QUEUE_ACTION_INTERRUPT, sessionId: 'sess_1', queueItemId: 'q_1' },
      },
      {
        key: FEISHU_QUEUE_ACTION_CANCEL,
        label: '取消排队',
        primary: false,
        value: { action: FEISHU_QUEUE_ACTION_CANCEL, sessionId: 'sess_1', queueItemId: 'q_1' },
      },
    ],
  );

  const card = buildFeishuQueuedCard({ position: 2, sessionId: 'sess_1', queueItemId: 'q_1' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header, undefined, 'queued card must not carry a work-order header');
  assert.equal((card.config as Record<string, unknown>).width_mode, 'default');
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 2);
  assert.equal(elements[0]?.tag, 'markdown');
  assert.equal(
    elements[0]?.content,
    "<font color='grey'>已加入队列（第 2 位），等待当前任务完成</font>",
  );
  const row = elements[1] as {
    tag: string;
    columns: Array<{ elements: Array<Record<string, unknown>> }>;
  };
  assert.equal(row.tag, 'column_set');
  assert.equal(row.columns.length, 2);
  const first = row.columns[0]?.elements[0] as Record<string, unknown>;
  assert.equal(first.type, 'primary');
  assert.deepEqual(first.text, { tag: 'plain_text', content: '插队执行' });
  const firstValue = ((first.behaviors as Array<Record<string, unknown>>)[0]?.value ??
    {}) as Record<string, unknown>;
  assert.equal(firstValue.action, FEISHU_QUEUE_ACTION_INTERRUPT);
  assert.equal(firstValue.sessionId, 'sess_1');
  assert.equal(firstValue.queueItemId, 'q_1');
  const second = row.columns[1]?.elements[0] as Record<string, unknown>;
  assert.equal(second.type, 'default');
  assert.deepEqual(second.text, { tag: 'plain_text', content: '取消排队' });
  const secondValue = ((second.behaviors as Array<Record<string, unknown>>)[0]?.value ??
    {}) as Record<string, unknown>;
  assert.equal(secondValue.action, FEISHU_QUEUE_ACTION_CANCEL);
  assert.equal(secondValue.sessionId, 'sess_1');
  assert.equal(secondValue.queueItemId, 'q_1');

  const fallback = buildFeishuQueuedCard({ sessionId: 'sess_1', queueItemId: 'q_1' });
  const fallbackElements = (fallback.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.equal(
    fallbackElements[0]?.content,
    "<font color='grey'>已加入队列，等待当前任务完成</font>",
  );
});

test('buildFeishuQueueCanceledCard renders terminal grey card without buttons or header', () => {
  const card = buildFeishuQueueCanceledCard();
  assert.equal(card.schema, '2.0');
  assert.equal(card.header, undefined);
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1);
  assert.equal(elements[0]?.tag, 'markdown');
  assert.equal(elements[0]?.content, "<font color='grey'>已取消排队</font>");
  assert.ok(!elements.some((e) => e.tag === 'column_set'));
});

/* ============================================================
   Local file:// dead-link stripping for Feishu mobile
   ============================================================ */

test('stripFeishuLocalFileLinks: strips Windows/Unix/Chinese/parenthesized file links into code labels', () => {
  assert.equal(
    stripFeishuLocalFileLinks('[notes.md](file:///D:/code/notes.md)'),
    '`notes.md`',
  );
  assert.equal(
    stripFeishuLocalFileLinks('[app.ts](file:///C:/a/b/app.ts#L10-L20)'),
    '`app.ts`',
  );
  assert.equal(
    stripFeishuLocalFileLinks('[`foo.ts`](file:///tmp/foo.ts)'),
    '`foo.ts`',
  );
  assert.equal(
    stripFeishuLocalFileLinks('[报告.pdf](<file:///C:/My Docs/报告.pdf>)'),
    '`报告.pdf`',
  );
  assert.equal(
    stripFeishuLocalFileLinks('[spec](FILE://localhost/C:/a(1)/spec.md)'),
    '`spec`',
  );
  assert.equal(
    stripFeishuLocalFileLinks('[说明](file:///Users/me/文档/说明 文本.md)'),
    '`说明`',
  );
});

test('stripFeishuLocalFileLinks: handles images, empty labels, and wrapped backticks safely', () => {
  assert.equal(stripFeishuLocalFileLinks('![预览](file:///D:/a/preview.png)'), '`预览`');
  assert.equal(stripFeishuLocalFileLinks('[](file:///D:/a/empty.md)'), '');
  assert.equal(
    stripFeishuLocalFileLinks('[a`b](file:///D:/a/x.txt)'),
    '``a`b``',
  );
});

test('stripFeishuLocalFileLinks: preserves http/https/mailto links untouched', () => {
  const markdown = [
    '[Docs](https://example.com/a)',
    '[Local](http://127.0.0.1:4310)',
    '[Mail](mailto:dev@example.com)',
  ].join('\n');
  assert.equal(stripFeishuLocalFileLinks(markdown), markdown);
});

test('stripFeishuLocalFileLinks: skips fenced code blocks and inline code spans', () => {
  const markdown = [
    '真实链接 [notes.md](file:///D:/code/notes.md)',
    '```md',
    '[x](file:///a/b)',
    '```',
    '~~~',
    '[x](file:///a/b)',
    '~~~',
    '行内 `[x](file:///a/b)` 与 ``[y](file:///c/d)`` 保留',
  ].join('\n');
  const out = stripFeishuLocalFileLinks(markdown);
  assert.equal(
    out,
    [
      '真实链接 `notes.md`',
      '```md',
      '[x](file:///a/b)',
      '```',
      '~~~',
      '[x](file:///a/b)',
      '~~~',
      '行内 `[x](file:///a/b)` 与 ``[y](file:///c/d)`` 保留',
    ].join('\n'),
  );
});

test('buildFeishuMarkdownCardV2: strips file:// dead links while keeping real links', () => {
  const markdown = [
    '请看 [notes.md](file:///D:/code/notes.md) 与 [app.ts](file:///C:/a/b/app.ts#L10-L20)',
    '参考 [Docs](https://example.com/a) 和 [Local](http://127.0.0.1:4310)',
  ].join('\n');
  const card = buildFeishuMarkdownCardV2(markdown);
  assert.ok(!JSON.stringify(card).includes('file://'));
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const content = String(elements[0]?.content);
  assert.ok(content.includes('`notes.md`'));
  assert.ok(content.includes('`app.ts`'));
  assert.ok(content.includes('[Docs](https://example.com/a)'));
  assert.ok(content.includes('[Local](http://127.0.0.1:4310)'));
});

test('FeishuCardStreamSession: strips file:// dead links in streaming updates and final card', async () => {
  const mock = makeCardKitMock();
  const session = new FeishuCardStreamSession({
    client: mock.client,
    throttleMs: 10,
    sendCardById: async () => 'om_1',
    sendFallbackCard: async () => 'om_fb',
    patchFallbackCard: async () => {},
  });

  await session.start('打开 [notes.md](file:///D:/code/notes.md)');
  const initialCard = parseCard(mock.createCalls[0]?.data.data ?? '{}');
  assert.ok(!JSON.stringify(initialCard).includes('file://'));
  const initialElements = (initialCard.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.equal(initialElements[0]?.content, '打开 `notes.md`');

  session.pushDelta('更新 [app.ts](file:///C:/a/b/app.ts#L10-L20)');
  await waitFor(() => mock.contentCalls.length >= 1);
  assert.equal(mock.contentCalls[0]?.data.content, '更新 `app.ts`');
  assert.ok(!String(mock.contentCalls[0]?.data.content).includes('file://'));

  await session.finish('最终 [报告.pdf](<file:///C:/My Docs/报告.pdf>)');
  assert.ok(!String(mock.updateCalls[0]?.data.card.data).includes('file://'));
  const finalCard = parseCard(mock.updateCalls[0]?.data.card.data ?? '{}');
  const finalElements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(finalElements[0]?.content, '最终 `报告.pdf`');
});

/* ============================================================
   USAGE SUMMARY CARD & TURN FOOTNOTE
   ============================================================ */

function makeUsageSummary(overrides: {
  range?: 'today' | '7d' | '30d' | 'all';
  totalTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  cacheHitRate?: number;
  turnCount?: number;
  operatorTokens?: number;
  commanderTokens?: number;
  pelicanTokens?: number;
  usd?: number;
  cny?: number;
  reportedCostUsd?: number | null;
} = {}) {
  const totalTokens = overrides.totalTokens ?? 0;
  const uncached = overrides.uncachedInputTokens ?? 0;
  const cacheRead = overrides.cacheReadTokens ?? 0;
  const cacheCreation = overrides.cacheCreationTokens ?? 0;
  const output = overrides.outputTokens ?? 0;
  const operatorTokens = overrides.operatorTokens ?? 0;
  const commanderTokens = overrides.commanderTokens ?? 0;
  const pelicanTokens = overrides.pelicanTokens ?? 0;
  return {
    range: overrides.range ?? ('today' as const),
    projectId: null,
    totals: {
      totalTokens,
      totalInputTokens: uncached + cacheRead + cacheCreation,
      uncachedInputTokens: uncached,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheCreation,
      outputTokens: output,
      reasoningTokens: 0,
      cacheHitRate: overrides.cacheHitRate ?? 0,
      cacheSavedTokens: cacheRead,
      turnCount: overrides.turnCount ?? (totalTokens > 0 ? 1 : 0),
    },
    roleSplit: {
      strongTokens: commanderTokens + pelicanTokens,
      weakTokens: operatorTokens,
      pelicanTokens,
      commanderTokens,
      operatorTokens,
      weakRatio: totalTokens > 0 ? operatorTokens / totalTokens : 0,
    },
    costs: {
      reportedCostUsd: overrides.reportedCostUsd ?? null,
      estimatedByCurrency: { USD: overrides.usd ?? 0, CNY: overrides.cny ?? 0 },
    },
    alert: { dailyTokenLimit: null, todayTokens: 0, exceeded: false },
    trend: [],
  };
}

function makeUsageModelItem(
  key: string,
  totalTokens: number,
  estimated: { USD: number; CNY: number },
  reportedCostUsd: number | null = null,
) {
  return {
    key,
    label: key,
    totalTokens,
    uncachedInputTokens: totalTokens,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    turnCount: 1,
    reportedCostUsd,
    estimatedByCurrency: estimated,
  };
}

test('buildUsageSummaryCard: totals, dual-currency cost, roles and top 3 models', () => {
  const result = buildUsageSummaryCard({
    range: '7d',
    summary: makeUsageSummary({
      range: '7d',
      totalTokens: 10000,
      uncachedInputTokens: 2000,
      cacheReadTokens: 5500,
      cacheCreationTokens: 500,
      outputTokens: 2000,
      cacheHitRate: 0.6875,
      turnCount: 4,
      operatorTokens: 4000,
      commanderTokens: 4000,
      pelicanTokens: 2000,
      usd: 0.0123,
      cny: 0.5,
    }),
    modelItems: [
      makeUsageModelItem('model-a', 5000, { USD: 0.01, CNY: 0 }),
      makeUsageModelItem('model-b', 3000, { USD: 0.0023, CNY: 0.5 }),
      makeUsageModelItem('model-c', 1000, { USD: 0.001, CNY: 0 }),
      makeUsageModelItem('model-d', 900, { USD: 0.001, CNY: 0 }),
      makeUsageModelItem('model-z', 100, { USD: 0.001, CNY: 0 }),
    ],
  });
  const md = result.markdown;
  assert.ok(md.includes('**Token 用量 · 近 7 天**'));
  assert.ok(md.includes('总 Tokens：**10K** · 4 轮'));
  assert.ok(md.includes('输入 2K'));
  assert.ok(md.includes('输出 2K'));
  assert.ok(md.includes('缓存读 5.5K'));
  assert.ok(md.includes('缓存写 500'));
  assert.ok(md.includes('缓存命中率：68.8%'));
  assert.ok(md.includes('≈ $0.0123'));
  assert.ok(md.includes('≈ ¥0.5'));
  assert.ok(!md.includes('部分模型未配单价'));

  const opIdx = md.indexOf('- Operator：');
  const cmdIdx = md.indexOf('- Commander：');
  const pelIdx = md.indexOf('- 鹈鹕：');
  assert.ok(opIdx >= 0 && cmdIdx > opIdx && pelIdx > cmdIdx);

  assert.ok(md.includes('| model-a | 5K | 50% |'));
  assert.ok(md.includes('| model-b | 3K | 30% |'));
  assert.ok(md.includes('| model-c | 1K | 10% |'));
  assert.ok(!md.includes('model-d'));
  assert.ok(!md.includes('model-z'));

  assert.equal(result.buttons.length, 3);
  assert.deepEqual(
    result.buttons.map((button) => button.label),
    ['今日', '近 7 天', '近 30 天'],
  );
  assert.deepEqual(
    result.buttons.map((button) => button.replyText),
    ['/usage today', '/usage 7d', '/usage 30d'],
  );
  for (const button of result.buttons) {
    assert.equal(button.value.action, FEISHU_USAGE_ACTION_RANGE);
  }
  assert.equal(result.buttons[1]?.primary, true);
});

test('buildUsageSummaryCard: unpriced model hint', () => {
  const result = buildUsageSummaryCard({
    range: 'all',
    summary: makeUsageSummary({ range: 'all', totalTokens: 5000, uncachedInputTokens: 5000 }),
    modelItems: [makeUsageModelItem('unpriced-model', 5000, { USD: 0, CNY: 0 })],
  });
  assert.ok(result.markdown.includes('**Token 用量 · 全部**'));
  assert.ok(result.markdown.includes('估算费用：—'));
  assert.ok(result.markdown.includes('部分模型未配单价，可在凭据中心设置'));
});

test('buildUsageSummaryCard: empty data renders placeholder and buttons', () => {
  const result = buildUsageSummaryCard({
    range: 'today',
    summary: makeUsageSummary(),
    modelItems: [],
  });
  assert.ok(result.markdown.includes('**Token 用量 · 今日**'));
  assert.ok(result.markdown.includes('暂无用量记录'));
  assert.ok(!result.markdown.includes('Top 3 模型'));
  assert.equal(result.buttons.length, 3);
});

test('formatFeishuTurnUsageFootnote: formats tokens, cache hit rate and optional costs', () => {
  assert.equal(formatFeishuTokenCount(12400), '12.4K');
  assert.equal(formatFeishuTurnUsageFootnote({ totalTokens: 0 }), '');
  assert.equal(
    formatFeishuTurnUsageFootnote({ totalTokens: 12400, cacheHitRate: 0.78 }),
    '本轮 12.4K tok · 缓存命中 78%',
  );
  const withCost = formatFeishuTurnUsageFootnote({
    totalTokens: 12400,
    cacheHitRate: 0.78,
    estimatedCostUsd: 0.0123,
    estimatedCostCny: 0.5,
  });
  assert.ok(withCost.includes('≈ $0.0123'));
  assert.ok(withCost.includes('≈ ¥0.5'));
});

test('completion card footnote is only rendered when provided', () => {
  const off = buildFeishuMarkdownCardV2('完成');
  const offElements = (off.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(offElements.length, 1);

  const on = buildFeishuMarkdownCardV2('完成', {
    footnote: '本轮 12.4K tok · 缓存命中 78%',
  });
  const onElements = (on.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(onElements.length, 2);
  assert.ok(String(onElements[1]?.content).includes("font color='grey'"));
  assert.ok(String(onElements[1]?.content).includes('本轮 12.4K tok'));
});
