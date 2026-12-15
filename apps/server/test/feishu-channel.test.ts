import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildFeishuMarkdownCard,
  chunkMarkdownForFeishu,
  FeishuChannelAdapter,
  parseFeishuPostContent,
  parseFeishuTextContent,
} from '../src/channels/feishu-adapter.ts';
import type {
  FeishuEventDispatcherLike,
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

test('buildFeishuMarkdownCard produces valid interactive card JSON', () => {
  const card = buildFeishuMarkdownCard('标题', '**正文**', 'green');
  const config = card.config as Record<string, unknown>;
  const header = card.header as Record<string, unknown>;
  const elements = card.elements as Array<Record<string, unknown>>;

  assert.equal(config.wide_screen_mode, true);
  assert.equal(header.template, 'green');
  assert.equal((header.title as Record<string, unknown>).content, '标题');
  assert.equal(elements.length, 1);
  assert.equal(elements[0].tag, 'div');
  assert.equal((elements[0].text as Record<string, unknown>).tag, 'lark_md');
  assert.equal((elements[0].text as Record<string, unknown>).content, '**正文**');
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
  assert.equal(sentCard.header.template, 'blue');
  assert.equal(sentCard.elements[0].text.content, '处理中...');

  const updated = await adapter.updateMarkdownCard(sent.messageId, '完成', '最终结果', {
    template: 'green',
    chatId: 'oc_chat',
  });
  assert.equal(updated.messageId, 'om_sent_1');
  assert.equal(fake.patchCalls.length, 1);
  assert.equal(fake.patchCalls[0].path.message_id, 'om_sent_1');
  const patchedCard = JSON.parse(fake.patchCalls[0].data.content);
  assert.equal(patchedCard.header.template, 'green');
  assert.equal(patchedCard.elements[0].text.content, '最终结果');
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
  assert.equal(fallbackCard.elements[0].text.content, '新内容');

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
