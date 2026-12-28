import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  buildFeishuDecisionButtons,
  buildFeishuMarkdownCard,
  chunkMarkdownForFeishu,
  extractDecisionOptions,
  FeishuChannelAdapter,
  FEISHU_MAX_FILE_BYTES,
  parseFeishuFileContent,
  parseFeishuPostContent,
  parseFeishuTextContent,
  resolveFeishuFileType,
} from '../src/channels/feishu-adapter.ts';
import type {
  FeishuEventDispatcherLike,
  FeishuFileCreatePayload,
  FeishuMessageCreatePayload,
  FeishuMessagePatchPayload,
  FeishuResourceResponseLike,
  FeishuSdkClientLike,
  FeishuSdkClients,
  FeishuWsClientLike,
} from '../src/channels/feishu-adapter.ts';
import type { IncomingChannelMessage } from '../src/channels/types.ts';

interface FakeSdkOptions {
  startError?: Error;
  patchError?: Error;
  patchCode?: number;
  resource?: (payload: {
    path: { message_id: string; file_key: string };
    params: { type: string };
  }) => Promise<FeishuResourceResponseLike>;
}

function makeFakeSdk(opts: FakeSdkOptions = {}) {
  const createCalls: FeishuMessageCreatePayload[] = [];
  const patchCalls: FeishuMessagePatchPayload[] = [];
  const fileCalls: FeishuFileCreatePayload[] = [];
  const resourceCalls: Array<{
    path: { message_id: string; file_key: string };
    params: { type: string };
  }> = [];
  const startCalls: Array<{ eventDispatcher: FeishuEventDispatcherLike }> = [];
  const closeCalls: Array<{ force?: boolean } | undefined> = [];
  let handles: Record<string, (data: unknown) => unknown> = {};
  let seq = 0;

  const client: FeishuSdkClientLike = {
    im: {
      message: {
        create: async (payload) => {
          createCalls.push(payload);
          return { code: 0, data: { message_id: `om_sent_${++seq}` } };
        },
        patch: async (payload) => {
          patchCalls.push(payload);
          if (opts.patchError) throw opts.patchError;
          if (opts.patchCode) return { code: opts.patchCode, msg: 'patch_rejected' };
          return { code: 0, data: {} };
        },
      },
      file: {
        create: async (payload) => {
          fileCalls.push(payload);
          const file = payload.data.file;
          if (!Buffer.isBuffer(file)) {
            await new Promise<void>((resolve, reject) => {
              file.once('error', reject);
              file.once('end', resolve);
              file.resume();
            });
          }
          return { code: 0, data: { file_key: `file_key_${++seq}` } };
        },
      },
      messageResource: {
        get: async (payload) => {
          resourceCalls.push(payload);
          if (!opts.resource) throw new Error('unexpected messageResource.get call');
          return opts.resource(payload);
        },
      },
    },
  };

  const wsClient: FeishuWsClientLike = {
    start: async (params) => {
      startCalls.push(params);
      if (opts.startError) throw opts.startError;
    },
    close: (params) => {
      closeCalls.push(params);
    },
  };

  const eventDispatcher: FeishuEventDispatcherLike = {
    register(map) {
      handles = map;
      return this;
    },
  };

  const factory = (): FeishuSdkClients => ({ client, wsClient, eventDispatcher });

  return {
    client,
    wsClient,
    eventDispatcher,
    factory,
    createCalls,
    patchCalls,
    fileCalls,
    resourceCalls,
    startCalls,
    closeCalls,
    getHandles: () => handles,
  };
}

function makeUploadsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-feishu-test-'));
}

function makeAdapter(
  fake: ReturnType<typeof makeFakeSdk>,
  uploadsDir = makeUploadsDir(),
  logs: string[] = [],
): FeishuChannelAdapter {
  return new FeishuChannelAdapter({
    appId: 'cli_test',
    appSecret: 'secret',
    uploadsDir,
    onLog: (message) => {
      logs.push(message);
    },
    createSdkClients: fake.factory,
  });
}

function receiveEvent(message: {
  message_id: string;
  message_type: string;
  content: string;
  chat_id?: string;
  chat_type?: string;
}, openId = 'ou_owner') {
  return {
    sender: { sender_id: { open_id: openId } },
    message: {
      message_id: message.message_id,
      chat_id: message.chat_id ?? 'oc_chat_1',
      chat_type: message.chat_type ?? 'p2p',
      message_type: message.message_type,
      content: message.content,
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('duplicate message_id events are ignored (idempotent delivery)', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });

  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1'];
  assert.ok(handler, 'im.message.receive_v1 handler should be registered');

  const event = receiveEvent({
    message_id: 'om_dup_1',
    message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 hello' }),
  });
  const firstCall = handler!(event);
  const secondCall = handler!(event);
  assert.ok(firstCall instanceof Promise);
  await Promise.resolve(firstCall);
  await Promise.resolve(secondCall);

  await waitFor(() => received.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(received.length, 1);
  assert.equal(received[0].messageId, 'om_dup_1');
  assert.equal(received[0].channel, 'feishu');
  assert.equal(received[0].chatId, 'oc_chat_1');
  assert.equal(received[0].chatType, 'p2p');
  assert.equal(received[0].senderId, 'ou_owner');
  assert.equal(received[0].text, 'hello');
  await adapter.stop();
});

test('text parsing strips mention placeholders and post parsing extracts rich text', () => {
  assert.equal(
    parseFeishuTextContent(JSON.stringify({ text: '@_user_1  你好 <at user_id="ou_x">Bot</at> ' })),
    '你好',
  );
  assert.equal(parseFeishuTextContent(JSON.stringify({ text: '@_user_1 /help' })), '/help');

  const postContent = JSON.stringify({
    zh_cn: {
      title: '日报',
      content: [
        [
          { tag: 'text', text: '第一段' },
          { tag: 'a', text: '链接', href: 'https://example.com' },
        ],
        [
          { tag: 'img', image_key: 'img_abc' },
          { tag: 'text', text: '第二段' },
          { tag: 'at', user_name: '张三' },
        ],
      ],
    },
  });
  const post = parseFeishuPostContent(postContent);
  assert.deepEqual(post.imageKeys, ['img_abc']);
  assert.equal(post.text, '日报\n第一段链接\n第二段@张三');
});

test('image messages are downloaded into uploadsDir and emitted as ImageAttachment', async () => {
  const uploadsDir = makeUploadsDir();
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const fake = makeFakeSdk({
    resource: async () => ({
      headers: {
        'content-type': 'image/png',
        'content-length': String(imageBytes.length),
      },
      writeFile: async (filePath: string) => {
        await fs.promises.writeFile(filePath, imageBytes);
      },
    }),
  });
  const adapter = makeAdapter(fake, uploadsDir);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });

  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1'];
  await Promise.resolve(
    handler!(
      receiveEvent({
        message_id: 'om_img_1',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_key_1' }),
      }),
    ),
  );

  await waitFor(() => received.length === 1);
  assert.equal(fake.resourceCalls.length, 1);
  assert.deepEqual(fake.resourceCalls[0], {
    path: { message_id: 'om_img_1', file_key: 'img_key_1' },
    params: { type: 'image' },
  });

  const message = received[0];
  assert.equal(message.text, '');
  assert.equal(message.attachments?.length, 1);
  const attachment = message.attachments![0];
  assert.match(attachment.name, /^feishu_\d+_[a-z0-9]+\.png$/);
  assert.equal(attachment.mimeType, 'image/png');
  assert.ok(attachment.url.startsWith('/api/uploads/'));
  assert.ok(attachment.filePath);
  assert.equal(path.dirname(attachment.filePath!), uploadsDir);
  assert.deepEqual(await fs.promises.readFile(attachment.filePath!), imageBytes);

  await adapter.stop();
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('file messages are streamed into uploadsDir and emitted as FileAttachment', async () => {
  const uploadsDir = makeUploadsDir();
  const fileBytes = Buffer.from('feishu file payload');
  const fake = makeFakeSdk({
    resource: async () => ({
      headers: { 'content-length': String(fileBytes.length) },
      getReadableStream: () => Readable.from([fileBytes]),
    }),
  });
  const adapter = makeAdapter(fake, uploadsDir);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });

  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1'];
  await Promise.resolve(
    handler!(
      receiveEvent({
        message_id: 'om_file_1',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'file_key_1', file_name: 'report.pdf' }),
      }),
    ),
  );

  await waitFor(() => received.length === 1);
  assert.deepEqual(fake.resourceCalls[0], {
    path: { message_id: 'om_file_1', file_key: 'file_key_1' },
    params: { type: 'file' },
  });
  const message = received[0];
  assert.equal(message.text, '');
  assert.equal(message.files?.length, 1);
  const attachment = message.files![0];
  assert.equal(attachment.name, 'report.pdf');
  assert.equal(attachment.mimeType, 'application/octet-stream');
  assert.equal(attachment.size, fileBytes.length);
  assert.equal(attachment.projectScope, 'feishu');
  assert.ok(attachment.path.startsWith(path.join(uploadsDir, 'files', 'feishu') + path.sep));
  assert.deepEqual(await fs.promises.readFile(attachment.path), fileBytes);

  await adapter.stop();
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('file download failures and oversized files are logged and skipped gracefully', async () => {
  const uploadsDir = makeUploadsDir();
  const logs: string[] = [];
  const fake = makeFakeSdk({
    resource: async (payload) => {
      if (payload.path.file_key === 'fk_throw') throw new Error('download boom');
      return {
        headers: { 'content-length': String(201 * 1024 * 1024) },
        getReadableStream: () => Readable.from([Buffer.from('x')]),
      };
    },
  });
  const adapter = makeAdapter(fake, uploadsDir, logs);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });

  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1'];
  await Promise.resolve(
    handler!(
      receiveEvent({
        message_id: 'om_file_throw',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'fk_throw', file_name: 'a.pdf' }),
      }),
    ),
  );
  await Promise.resolve(
    handler!(
      receiveEvent({
        message_id: 'om_file_large',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'fk_large', file_name: 'b.pdf' }),
      }),
    ),
  );
  await waitFor(() => logs.length >= 2);

  assert.equal(received.length, 0);
  assert.ok(logs.includes('feishu file download failed'));
  assert.ok(logs.includes('feishu file exceeds size limit'));
  await adapter.stop();
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('parseFeishuFileContent and resolveFeishuFileType cover Feishu file metadata', () => {
  assert.deepEqual(
    parseFeishuFileContent(JSON.stringify({ file_key: 'fk_1', file_name: '报告.pdf' })),
    { fileKey: 'fk_1', fileName: '报告.pdf' },
  );
  assert.equal(parseFeishuFileContent('not-json'), null);
  assert.equal(resolveFeishuFileType('a.opus'), 'opus');
  assert.equal(resolveFeishuFileType('a.mp4'), 'mp4');
  assert.equal(resolveFeishuFileType('a.pdf'), 'pdf');
  assert.equal(resolveFeishuFileType('a.doc'), 'doc');
  assert.equal(resolveFeishuFileType('a.docx'), 'doc');
  assert.equal(resolveFeishuFileType('a.xls'), 'xls');
  assert.equal(resolveFeishuFileType('a.xlsx'), 'xls');
  assert.equal(resolveFeishuFileType('a.ppt'), 'ppt');
  assert.equal(resolveFeishuFileType('a.pptx'), 'ppt');
  assert.equal(resolveFeishuFileType('a.bin'), 'stream');
});

test('sendFile maps extensions to Feishu file_type and sends a file message', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const dir = makeUploadsDir();
  const cases: Array<[string, string]> = [
    ['audio.opus', 'opus'],
    ['clip.mp4', 'mp4'],
    ['report.pdf', 'pdf'],
    ['notes.docx', 'doc'],
    ['sheet.xlsx', 'xls'],
    ['slides.pptx', 'ppt'],
    ['archive.bin', 'stream'],
  ];

  for (const [name, expected] of cases) {
    const filePath = path.join(dir, name);
    await fs.promises.writeFile(filePath, `content-${name}`);
    const sent = await adapter.sendFile('oc_chat_file', filePath);
    assert.ok(sent.messageId);
    assert.equal(fake.fileCalls.at(-1)?.data.file_type, expected);
    assert.equal(fake.fileCalls.at(-1)?.data.file_name, name);
    const msgPayload = fake.createCalls.at(-1);
    assert.ok(msgPayload);
    assert.deepEqual(msgPayload!.params, { receive_id_type: 'chat_id' });
    assert.equal(msgPayload!.data.receive_id, 'oc_chat_file');
    assert.equal(msgPayload!.data.msg_type, 'file');
    const content = JSON.parse(msgPayload!.data.content) as { file_key: string };
    assert.match(content.file_key, /^file_key_/);
  }

  assert.equal(fake.fileCalls.length, cases.length);
  assert.equal(fake.createCalls.length, cases.length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sendFile rejects files above the 30 MB Feishu upload limit', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const dir = makeUploadsDir();
  const bigPath = path.join(dir, 'big.zip');
  await fs.promises.writeFile(bigPath, '');
  await fs.promises.truncate(bigPath, FEISHU_MAX_FILE_BYTES + 1);

  await assert.rejects(
    () => adapter.sendFile('oc_chat', bigPath),
    /文件超过飞书 30 MB 发送上限，请直接在桌面端查看/,
  );
  assert.equal(fake.fileCalls.length, 0);
  assert.equal(fake.createCalls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('chunkMarkdownForFeishu splits long markdown safely and preserves code fences', () => {
  const codeLines = Array.from(
    { length: 200 },
    (_, index) => `const value_${index} = ${index}; // padding padding`,
  );
  const markdown = ['# 标题', '', '```ts', ...codeLines, '```', '', '结尾段落'].join('\n');

  const chunks = chunkMarkdownForFeishu(markdown, 400);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 400, `chunk length ${chunk.length} exceeds 400`);
    const fenceLines = chunk.match(/^```/gm) ?? [];
    assert.equal(fenceLines.length % 2, 0, 'code fences must stay balanced in every chunk');
  }
  for (const sample of ['# 标题', 'const value_0 = 0;', 'const value_199 = 199;', '结尾段落']) {
    assert.ok(chunks.some((chunk) => chunk.includes(sample)), `missing content: ${sample}`);
  }
});

test('buildFeishuMarkdownCard produces a Card JSON 2.0 payload with native markdown', () => {
  const markdown = ['### 小节', '', '行内 `inline code` 保留', '', '```ts', 'const a = 1;', '```'].join('\n');
  const card = buildFeishuMarkdownCard('标题', markdown);
  const config = card.config as Record<string, unknown>;
  const body = card.body as Record<string, unknown>;
  const elements = body.elements as Array<Record<string, unknown>>;

  assert.equal(card.schema, '2.0');
  assert.equal(config.update_multi, true);
  assert.equal(config.width_mode, 'fill');
  assert.equal(body.direction, 'vertical');
  assert.equal(elements.length, 1);
  assert.equal(elements[0].tag, 'markdown');

  const content = elements[0].content as string;
  assert.ok(content.includes('### 小节'), 'h3 heading must survive verbatim');
  assert.ok(content.includes('`inline code`'), 'inline code must survive verbatim');
  assert.ok(content.includes('```ts\nconst a = 1;\n```'), 'code fence must survive verbatim');
  assert.equal(card.header, undefined, 'plain replies must not carry a header');

  assert.equal(buildFeishuMarkdownCard('标题', '正文', 'blue').header, undefined);
  assert.equal(buildFeishuMarkdownCard('标题', '', undefined).schema, '2.0');

  const warning = buildFeishuMarkdownCard('巡视预警', '异常', 'orange');
  assert.equal(warning.schema, '2.0');
  assert.deepEqual(warning.header, {
    title: { tag: 'plain_text', content: '巡视预警' },
    template: 'orange',
  });
  assert.equal((buildFeishuMarkdownCard('预警', 'x', 'yellow').header as Record<string, unknown>).template, 'yellow');
  assert.equal((buildFeishuMarkdownCard('执行出错', 'boom', 'red').header as Record<string, unknown>).template, 'red');

  const notified = buildFeishuMarkdownCard('系统通知', '维护中', 'blue', { header: true });
  assert.equal((notified.header as Record<string, unknown>).template, 'blue');
  assert.equal(buildFeishuMarkdownCard('静默', '正文', 'red', { header: false }).header, undefined);
});

test('sendMarkdownCard and updateMarkdownCard patch in place, append chunks, and fall back on patch failure', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);

  const sent = await adapter.sendMarkdownCard('oc_chat', '受理', '处理中...', { template: 'blue' });
  assert.equal(sent.messageId, 'om_sent_1');
  assert.equal(fake.createCalls.length, 1);
  const createPayload = fake.createCalls[0];
  assert.equal(createPayload.params.receive_id_type, 'chat_id');
  assert.equal(createPayload.data.receive_id, 'oc_chat');
  assert.equal(createPayload.data.msg_type, 'interactive');
  const sentCard = JSON.parse(createPayload.data.content);
  assert.equal(sentCard.schema, '2.0');
  assert.equal(sentCard.config.update_multi, true);
  assert.equal(sentCard.config.width_mode, 'compact');
  assert.equal(sentCard.body.elements[0].tag, 'markdown');
  assert.equal(sentCard.body.elements[0].content, '处理中...');
  assert.equal(sentCard.header, undefined, 'the thinking placeholder must stay header-less');

  const updated = await adapter.updateMarkdownCard(sent.messageId, '完成', '最终结果', {
    template: 'red',
    chatId: 'oc_chat',
  });
  assert.equal(updated.messageId, 'om_sent_1');
  assert.equal(fake.patchCalls.length, 1);
  assert.equal(fake.patchCalls[0].path.message_id, 'om_sent_1');
  const patchedCard = JSON.parse(fake.patchCalls[0].data.content);
  assert.equal(patchedCard.schema, '2.0', 'patched card must match the 2.0 placeholder version');
  assert.equal((patchedCard.header as Record<string, unknown>).template, 'red');
  assert.equal(patchedCard.body.elements[0].tag, 'markdown');
  assert.equal(patchedCard.body.elements[0].content, '最终结果');
  assert.equal(fake.createCalls.length, 1);

  const longMarkdown = Array.from({ length: 40 }, (_, i) => `line-${i}-${'x'.repeat(30)}`).join('\n');

  const updatedLong = await adapter.updateMarkdownCard('om_card_2', '长报告', longMarkdown, {
    chatId: 'oc_chat',
    maxLen: 200,
  });
  assert.equal(updatedLong.messageId, 'om_card_2');
  assert.equal(fake.patchCalls.length, 2);
  const appended = fake.createCalls.slice(1);
  assert.ok(appended.length > 0);
  for (const call of appended) {
    assert.equal(call.params.receive_id_type, 'chat_id');
    assert.equal(call.data.msg_type, 'interactive');
    const appendedCard = JSON.parse(call.data.content);
    assert.equal(appendedCard.schema, '2.0');
    assert.equal(appendedCard.body.elements[0].tag, 'markdown');
  }

  const beforeSend = fake.createCalls.length;
  const firstLong = await adapter.sendMarkdownCard('oc_chat', '续发', longMarkdown, { maxLen: 200 });
  assert.ok(fake.createCalls.length - beforeSend > 1);
  assert.match(firstLong.messageId, /^om_sent_\d+$/);

  const failing = makeFakeSdk({ patchError: new Error('patch unavailable') });
  const failingAdapter = makeAdapter(failing);
  const fallback = await failingAdapter.updateMarkdownCard('om_missing', '降级', '新内容', {
    chatId: 'oc_chat',
  });
  assert.equal(failing.patchCalls.length, 1);
  assert.equal(failing.createCalls.length, 1);
  assert.equal(fallback.messageId, 'om_sent_1');
  const fallbackCard = JSON.parse(failing.createCalls[0].data.content);
  assert.equal(fallbackCard.schema, '2.0');
  assert.equal(fallbackCard.body.elements[0].content, '新内容');
  assert.equal(fallbackCard.header, undefined);

  const rejected = makeFakeSdk({ patchCode: 230001 });
  const rejectedAdapter = makeAdapter(rejected);
  const rejectedFallback = await rejectedAdapter.updateMarkdownCard('om_rejected', '降级', '回退内容', {
    chatId: 'oc_chat',
  });
  assert.equal(rejected.createCalls.length, 1);
  assert.equal(rejectedFallback.messageId, 'om_sent_1');
});

test('start and stop transition states and fire state-change callbacks', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const transitions: string[] = [];
  adapter.onStateChange((state) => transitions.push(state.state));
  assert.equal(adapter.getRuntimeState().state, 'disconnected');

  await adapter.start();
  let state = adapter.getRuntimeState();
  assert.equal(state.state, 'connected');
  assert.equal(state.lastError, null);
  assert.ok(state.connectedAt);
  assert.deepEqual(transitions, ['connecting', 'connected']);
  assert.equal(fake.startCalls.length, 1);

  await adapter.start();
  assert.equal(fake.startCalls.length, 1, 'duplicate start should be ignored');

  await adapter.stop();
  assert.equal(fake.closeCalls.length, 1);
  assert.deepEqual(fake.closeCalls[0], { force: true });
  state = adapter.getRuntimeState();
  assert.equal(state.state, 'disconnected');
  assert.equal(state.connectedAt, null);
  assert.equal(state.lastError, null);
  assert.deepEqual(transitions, ['connecting', 'connected', 'disconnected']);

  const failing = makeFakeSdk({ startError: new Error('network down') });
  const failingAdapter = makeAdapter(failing);
  const failTransitions: string[] = [];
  failingAdapter.onStateChange((stateChange) => failTransitions.push(stateChange.state));

  await failingAdapter.start();
  const errorState = failingAdapter.getRuntimeState();
  assert.equal(errorState.state, 'error');
  assert.equal(errorState.lastError, 'network down');
  assert.equal(errorState.connectedAt, null);
  assert.deepEqual(failTransitions, ['connecting', 'error']);
});

const DECISION_MARKDOWN = [
  '### 方案对比',
  '',
  '- **A**：保持先做卡',
  '- **B**：换一种做法',
  '',
  '### 待决策',
  '',
  '- **A [推荐]**：先发卡片再补按钮',
  '- **B**：一次性发完整卡片',
  '- **C**：只回文本',
  '',
  '### 备注',
  '- 这里不应被解析',
].join('\n');

test('extractDecisionOptions only reads the 待决策 block', () => {
  const options = extractDecisionOptions(DECISION_MARKDOWN);
  assert.deepEqual(options, [
    { key: 'A', label: '选 A（推荐）', replyText: 'a', primary: true },
    { key: 'B', label: '选 B', replyText: 'b', primary: false },
    { key: 'C', label: '选 C', replyText: 'c', primary: false },
  ]);

  // No 待决策 block: a plain A/B/C looking list must not become buttons.
  const plain = ['### 计划', '- A. 第一步', '- B. 第二步'].join('\n');
  assert.deepEqual(extractDecisionOptions(plain), []);
  assert.deepEqual(extractDecisionOptions(''), []);

  // Duplicate keys are de-duplicated and at most 4 options are kept.
  const dupes = [
    '待决策：',
    'A. 一',
    'B. 二',
    'A. 重复',
    'C. 三',
    'D. 四',
    'E. 五',
  ].join('\n');
  assert.deepEqual(
    extractDecisionOptions(dupes).map((option) => option.key),
    ['A', 'B', 'C', 'D'],
  );
});

test('buildFeishuMarkdownCard renders Card JSON 2.0 column_set buttons with callback behaviors', () => {
  const buttons = buildFeishuDecisionButtons(DECISION_MARKDOWN);
  assert.equal(buttons.length, 3);

  const card = buildFeishuMarkdownCard('待决策', DECISION_MARKDOWN, 'blue', { buttons });
  const body = card.body as { elements: Array<Record<string, unknown>> };
  assert.equal(body.elements[0].tag, 'markdown');

  const row = body.elements[1];
  assert.equal(row.tag, 'column_set', 'buttons must use the 2.0 column_set container, not tag="action"');
  assert.equal(row.flex_mode, 'none');
  assert.equal(row.horizontal_spacing, '8px');
  assert.ok(!body.elements.some((element) => element.tag === 'action'));

  const columns = row.columns as Array<Record<string, unknown>>;
  assert.equal(columns.length, 3);
  const firstButton = (columns[0].elements as Array<Record<string, unknown>>)[0];
  assert.equal(columns[0].tag, 'column');
  assert.equal(columns[0].width, 'auto');
  assert.equal(firstButton.tag, 'button');
  assert.deepEqual(firstButton.text, { tag: 'plain_text', content: '选 A（推荐）' });
  assert.equal(firstButton.type, 'primary');
  assert.equal(firstButton.size, 'small');
  assert.deepEqual(firstButton.behaviors, [
    { type: 'callback', value: { action: 'decision', key: 'A', choice: 'A', replyText: 'a' } },
  ]);
  const secondButton = (columns[1].elements as Array<Record<string, unknown>>)[0];
  assert.equal(secondButton.type, 'default');
  assert.deepEqual(secondButton.text, { tag: 'plain_text', content: '选 B' });

  // Backwards compatibility: no buttons option => markdown element only.
  const plainCard = buildFeishuMarkdownCard('t', 'body', 'blue');
  const plainBody = plainCard.body as { elements: Array<Record<string, unknown>> };
  assert.equal(plainBody.elements.length, 1);
});

test('sendMarkdownCard attaches decision buttons only for 待决策 markdown', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.sendMarkdownCard('oc_chat', '决策', DECISION_MARKDOWN, { template: 'blue' });
  const card = JSON.parse(fake.createCalls[0].data.content);
  const elements = card.body.elements as Array<Record<string, unknown>>;
  assert.equal(elements.length, 2);
  assert.equal(elements[1].tag, 'column_set');

  await adapter.sendMarkdownCard('oc_chat', '普通', '普通内容，没有决策');
  const plain = JSON.parse(fake.createCalls[1].data.content);
  assert.equal((plain.body.elements as Array<Record<string, unknown>>).length, 1);
});

test('card.action.trigger dispatches to the registered handler and returns toast + raw card', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const events: Array<Record<string, unknown>> = [];
  adapter.onCardAction(async (event) => {
    events.push({ ...event });
    return {
      toast: { type: 'success', content: '已选择 A' },
      updatedMarkdown: `${DECISION_MARKDOWN}\n\n已确认 A`,
    };
  });

  await adapter.start();
  const handler = fake.getHandles()['card.action.trigger'];
  assert.ok(handler, 'card.action.trigger handler should be registered');

  const result = (await Promise.resolve(
    handler!({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: 'om_card_9', open_chat_id: 'oc_chat_9' },
      action: { value: { action: 'decision', key: 'A', replyText: 'a' } },
    }),
  )) as Record<string, unknown>;

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    channel: 'feishu',
    openId: 'ou_clicker',
    chatId: 'oc_chat_9',
    messageId: 'om_card_9',
    value: { action: 'decision', key: 'A', replyText: 'a' },
  });

  assert.deepEqual(result.toast, { type: 'success', content: '已选择 A' });
  const card = result.card as { type: string; data: Record<string, unknown> };
  assert.equal(card.type, 'raw');
  assert.equal(card.data.schema, '2.0');
  const elements = (card.data.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1, 'the updated card must not re-render buttons');
  assert.equal(elements[0].tag, 'markdown');
  assert.match(String(elements[0].content), /已确认 A/);
  await adapter.stop();
});

test('card.action.trigger rebuilds the card from the markdown cache and degrades safely', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.start();

  const handler = fake.getHandles()['card.action.trigger']!;
  const noHandler = (await Promise.resolve(
    handler({ context: { open_message_id: 'om_unknown' }, action: { value: { key: 'B' } } }),
  )) as Record<string, unknown>;
  assert.equal((noHandler.toast as Record<string, unknown>).type, 'info');

  const sent = await adapter.sendMarkdownCard('oc_chat', '决策', DECISION_MARKDOWN, { template: 'blue' });
  adapter.onCardAction(async () => {
    throw new Error('boom');
  });
  const failed = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_x' },
      open_message_id: sent.messageId,
      open_chat_id: 'oc_chat',
      action: { value: { action: 'decision', key: 'B', replyText: 'b' } },
    }),
  )) as Record<string, unknown>;
  assert.equal((failed.toast as Record<string, unknown>).type, 'error');
  assert.equal(failed.card, undefined);

  adapter.onCardAction(async () => undefined);
  const cached = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_x' },
      open_message_id: sent.messageId,
      open_chat_id: 'oc_chat',
      action: { value: { action: 'decision', key: 'C', replyText: 'c' } },
    }),
  )) as Record<string, unknown>;
  const card = cached.card as { type: string; data: Record<string, unknown> };
  assert.equal(card.type, 'raw');
  const elements = (card.data.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1);
  assert.match(String(elements[0].content), /已选择：\*\*C\*\*/);
  assert.deepEqual(cached.toast, { type: 'success', content: '已选择 C' });
  await adapter.stop();
});

test('Card 2.0 upgrade: de-ticket regular replies, fold trace below body, and add grey footnote above buttons', () => {
  const regular = buildFeishuMarkdownCard('鹈鹕助理 · 回复', '普通回复', undefined, {
    statusTag: '已完成',
  });
  assert.equal(regular.header, undefined);

  const inProgress = buildFeishuMarkdownCard('鹈鹕助理 · 生成中', '生成中', undefined, {
    header: true,
    statusTag: '处理中',
  });
  assert.equal((inProgress.header as Record<string, unknown>).template, 'blue');

  const failed = buildFeishuMarkdownCard('鹈鹕助理 · 执行出错', '出错', 'red', {
    statusTag: '错误',
  });
  assert.equal((failed.header as Record<string, unknown>).template, 'red');

  const explicitTitle = buildFeishuMarkdownCard('任务结果', '结果', undefined, {
    header: true,
    statusTag: '已完成',
  });
  assert.deepEqual((explicitTitle.header as Record<string, unknown>).title, {
    tag: 'plain_text',
    content: '任务结果',
  });

  const buttons = buildFeishuDecisionButtons(DECISION_MARKDOWN);
  const upgraded = buildFeishuMarkdownCard('', '最终结果', undefined, {
    buttons,
    traceSteps: ['调用工具：read_file', '调用工具：edit_file'],
    toolCallCount: 2,
    durationMs: 6200,
    footnote: 'Commander · super-agent (dev) · 6.2s',
  });
  assert.equal(upgraded.header, undefined);
  const elements = (upgraded.body as { elements: Array<Record<string, unknown>> }).elements;
  const panelIndex = elements.findIndex((element) => element.tag === 'collapsible_panel');
  const footnoteIndex = elements.findIndex(
    (element) =>
      element.tag === 'markdown' && String(element.content).includes('Commander · super-agent'),
  );
  const buttonIndex = elements.findIndex((element) => element.tag === 'column_set');
  assert.ok(panelIndex > 0);
  assert.ok(footnoteIndex > panelIndex);
  assert.ok(buttonIndex > footnoteIndex);
  const panel = elements[panelIndex]!;
  assert.equal(panel.expanded, false);
  assert.equal(
    ((panel.header as { title: Record<string, unknown> }).title as Record<string, unknown>)
      .content,
    '处理轨迹 · 2 次工具调用 · 6.2s',
  );
  assert.equal(elements[footnoteIndex]?.text_size, 'notation');
  assert.ok(!JSON.stringify(upgraded).includes('undefined'));
  assert.ok(!JSON.stringify(upgraded).includes('NaN'));

  const quick = buildFeishuMarkdownCard('', '秒回', undefined, {
    footnote: 'Commander · super-agent · 1.0s',
  });
  assert.ok(
    !(quick.body as { elements: Array<Record<string, unknown>> }).elements.some(
      (element) => element.tag === 'collapsible_panel',
    ),
  );
});
