import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildFeishuDecisionButtons,
  buildFeishuMarkdownCard,
  extractDecisionOptions,
  extractFeishuApiError,
  FeishuChannelAdapter,
  isFeishuNativeImageFile,
} from '../src/channels/feishu-adapter.ts';
import type {
  FeishuDownloadResource,
  FeishuEventDispatcherLike,
  FeishuFileCreatePayload,
  FeishuImageCreatePayload,
  FeishuMessageCreatePayload,
  FeishuMessageGetPayload,
  FeishuMessageGetResponse,
  FeishuMessagePatchPayload,
  FeishuMessageReplyPayload,
  FeishuSdkClientLike,
  FeishuSdkClients,
  FeishuWsClientLike,
} from '../src/channels/feishu-adapter.ts';
import type {
  FeishuAudioTranscribeResult,
  FeishuAudioTranscriptionInput,
} from '../src/channels/feishu-audio.ts';
import type { IncomingChannelMessage, IMCardButton } from '../src/channels/types.ts';

interface FakeSdkOptions {
  resource?: (payload: {
    path: { message_id: string; file_key: string };
    params: { type: string };
  }) => Promise<FeishuDownloadResource>;
  getMessage?: (payload: FeishuMessageGetPayload) => Promise<FeishuMessageGetResponse>;
  noCardKit?: boolean;
  reactionCreateError?: boolean;
  reactionDeleteError?: boolean;
  fileCreateError?: unknown;
  imageCreateError?: unknown;
  messageCreateError?: (payload: FeishuMessageCreatePayload) => unknown;
}

function makeFakeSdk(opts: FakeSdkOptions = {}) {
  const createCalls: FeishuMessageCreatePayload[] = [];
  const replyCalls: FeishuMessageReplyPayload[] = [];
  const patchCalls: FeishuMessagePatchPayload[] = [];
  const fileCreateCalls: FeishuFileCreatePayload[] = [];
  const imageCreateCalls: FeishuImageCreatePayload[] = [];
  const resourceCalls: Array<{
    path: { message_id: string; file_key: string };
    params: { type: string };
  }> = [];
  const getCalls: FeishuMessageGetPayload[] = [];
  const reactionCreateCalls: Array<{
    path: { message_id: string };
    data: { reaction_type: { emoji_type: string } };
  }> = [];
  const reactionDeleteCalls: Array<{
    path: { message_id: string; reaction_id: string };
  }> = [];
  const cardCreateCalls: Array<{ data: { type: string; data: string } }> = [];
  const cardSettingsCalls: Array<{
    path: { card_id: string };
    data: { settings: string; sequence: number };
  }> = [];
  const cardUpdateCalls: Array<{
    path: { card_id: string };
    data: { card: { type: 'card_json'; data: string }; sequence: number };
  }> = [];
  const cardElementCalls: Array<{
    path: { card_id: string; element_id: string };
    data: { content: string; sequence: number };
  }> = [];
  let handles: Record<string, (data: unknown) => unknown> = {};
  let seq = 0;

  const client = {
    im: {
      message: {
        create: async (payload: FeishuMessageCreatePayload) => {
          createCalls.push(payload);
          const err = opts.messageCreateError?.(payload);
          if (err) throw err;
          return { code: 0, data: { message_id: `om_sent_${++seq}` } };
        },
        reply: async (payload: FeishuMessageReplyPayload) => {
          replyCalls.push(payload);
          return { code: 0, data: { message_id: `om_reply_${++seq}` } };
        },
        patch: async (payload: FeishuMessagePatchPayload) => {
          patchCalls.push(payload);
          return { code: 0, data: {} };
        },
        get: async (payload: FeishuMessageGetPayload) => {
          getCalls.push(payload);
          if (!opts.getMessage) throw new Error('unexpected message.get call');
          return opts.getMessage(payload);
        },
      },
      messageReaction: {
        create: async (payload: {
          path: { message_id: string };
          data: { reaction_type: { emoji_type: string } };
        }) => {
          reactionCreateCalls.push(payload);
          if (opts.reactionCreateError) throw new Error('reaction create failed');
          return { code: 0, data: { reaction_id: `rx_${++seq}` } };
        },
        delete: async (payload: { path: { message_id: string; reaction_id: string } }) => {
          reactionDeleteCalls.push(payload);
          if (opts.reactionDeleteError) throw new Error('reaction delete failed');
          return { code: 0, data: {} };
        },
      },
      file: {
        create: async (payload: FeishuFileCreatePayload) => {
          fileCreateCalls.push(payload);
          if (opts.fileCreateError) throw opts.fileCreateError;
          return { code: 0, data: { file_key: `fk_${++seq}` } };
        },
      },
      image: {
        create: async (payload: FeishuImageCreatePayload) => {
          imageCreateCalls.push(payload);
          if (opts.imageCreateError) throw opts.imageCreateError;
          return { code: 0, data: { image_key: `ik_${++seq}` } };
        },
      },
      messageResource: {
        get: async (payload: {
          path: { message_id: string; file_key: string };
          params: { type: string };
        }) => {
          resourceCalls.push(payload);
          if (!opts.resource) throw new Error('unexpected messageResource.get call');
          return opts.resource(payload);
        },
      },
    },
    ...(opts.noCardKit
      ? {}
      : {
          cardkit: {
            v1: {
              card: {
                create: async (payload: { data: { type: string; data: string } }) => {
                  cardCreateCalls.push(payload);
                  return { code: 0, data: { card_id: `card_${++seq}` } };
                },
                settings: async (payload: {
                  path: { card_id: string };
                  data: { settings: string; sequence: number };
                }) => {
                  cardSettingsCalls.push(payload);
                  return { code: 0, data: {} };
                },
                update: async (payload: {
                  path: { card_id: string };
                  data: { card: { type: 'card_json'; data: string }; sequence: number };
                }) => {
                  cardUpdateCalls.push(payload);
                  return { code: 0, data: {} };
                },
              },
              cardElement: {
                content: async (payload: {
                  path: { card_id: string; element_id: string };
                  data: { content: string; sequence: number };
                }) => {
                  cardElementCalls.push(payload);
                  return { code: 0, data: {} };
                },
              },
            },
          },
        }),
  } as unknown as FeishuSdkClientLike;

  const wsClient: FeishuWsClientLike = {
    start: async () => {},
    close: () => {},
  };
  const eventDispatcher: FeishuEventDispatcherLike = {
    register(map) {
      handles = map;
      return this;
    },
  };
  const factory = (): FeishuSdkClients => ({ client, wsClient, eventDispatcher });

  return {
    factory,
    createCalls,
    replyCalls,
    patchCalls,
    fileCreateCalls,
    imageCreateCalls,
    resourceCalls,
    getCalls,
    reactionCreateCalls,
    reactionDeleteCalls,
    cardCreateCalls,
    cardSettingsCalls,
    cardUpdateCalls,
    cardElementCalls,
    getHandles: () => handles,
  };
}

function makeAdapter(
  fake: ReturnType<typeof makeFakeSdk>,
  overrides: {
    asrProvider?: 'feishu' | 'openai' | 'off';
    transcribeAudio?: (
      input: FeishuAudioTranscriptionInput,
    ) => Promise<FeishuAudioTranscribeResult>;
    onLog?: (message: string, ...args: unknown[]) => void;
  } = {},
): FeishuChannelAdapter {
  return new FeishuChannelAdapter({
    appId: 'cli_test',
    appSecret: 'secret',
    uploadsDir: '/tmp/sa-feishu-adapter-test',
    ...overrides,
    createSdkClients: fake.factory,
  });
}

function receiveEvent(
  message: {
    message_id: string;
    message_type: string;
    content: string;
    chat_id?: string;
    parent_id?: string;
  },
  openId = 'ou_owner',
) {
  return {
    sender: { sender_id: { open_id: openId } },
    message: {
      message_id: message.message_id,
      chat_id: message.chat_id ?? 'oc_chat_1',
      chat_type: 'p2p',
      message_type: message.message_type,
      content: message.content,
      ...(message.parent_id ? { parent_id: message.parent_id } : {}),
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

function cardContent(payload: FeishuMessageCreatePayload | FeishuMessagePatchPayload): string {
  return payload.data.content;
}

test('audio message adds Typing reaction, downloads bytes, transcribes, and emits voiceTranscript', async () => {
  const fake = makeFakeSdk({
    resource: async () => Buffer.from('ogg-bytes'),
  });
  const transcribeInputs: FeishuAudioTranscriptionInput[] = [];
  const adapter = makeAdapter(fake, {
    transcribeAudio: async (input) => {
      transcribeInputs.push(input);
      return { ok: true, text: ' 你好世界 ', provider: 'feishu', durationMs: input.durationMs ?? null };
    },
  });
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();

  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_audio_1',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'fk_audio', duration: 1500 }),
      }),
    ),
  );

  await waitFor(() => received.length === 1);
  assert.deepEqual(fake.reactionCreateCalls[0], {
    path: { message_id: 'om_audio_1' },
    data: { reaction_type: { emoji_type: 'Typing' } },
  });
  assert.deepEqual(fake.resourceCalls[0], {
    path: { message_id: 'om_audio_1', file_key: 'fk_audio' },
    params: { type: 'file' },
  });
  assert.equal(fake.reactionDeleteCalls.length, 0, 'success keeps reaction for manager to clear');
  assert.equal(transcribeInputs.length, 1);
  assert.equal(transcribeInputs[0].durationMs, 1500);
  assert.equal(Buffer.from(transcribeInputs[0].audioBytes).toString(), 'ogg-bytes');

  const message = received[0];
  assert.equal(message.text, '你好世界');
  assert.equal(message.voiceTranscript, '你好世界');
  assert.equal(message.typingReactionId, 'rx_1');
  assert.equal(message.chatId, 'oc_chat_1');
  await adapter.stop();
});

test('audio message replies with a friendly card when ASR is disabled and clears the reaction', async () => {
  const fake = makeFakeSdk({
    resource: async () => {
      throw new Error('must not download when ASR is off');
    },
  });
  let transcribeCalled = false;
  const adapter = makeAdapter(fake, {
    asrProvider: 'off',
    transcribeAudio: async () => {
      transcribeCalled = true;
      return { ok: true, text: 'x', provider: 'feishu', durationMs: null };
    },
  });
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();

  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_audio_off',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'fk_off', duration: 1000 }),
      }),
    ),
  );

  await waitFor(() => fake.createCalls.length === 1);
  assert.equal(received.length, 0);
  assert.equal(transcribeCalled, false);
  assert.equal(fake.resourceCalls.length, 0);
  assert.equal(fake.reactionCreateCalls.length, 1);
  assert.equal(fake.reactionDeleteCalls.length, 1);
  assert.equal(fake.reactionDeleteCalls[0].path.reaction_id, 'rx_1');
  const cardJson = cardContent(fake.createCalls[0]);
  assert.ok(cardJson.includes('语音识别已关闭'));
  assert.ok(cardJson.includes('设置 → 消息通道 → 飞书 → 语音转文字'));
  const card = JSON.parse(cardJson) as Record<string, unknown>;
  assert.equal(card.schema, '2.0');
  await adapter.stop();
});

test('audio transcription failure replies with an actionable error card and clears the reaction', async () => {
  const fake = makeFakeSdk({
    resource: async () => Buffer.from('ogg-bytes'),
  });
  const adapter = makeAdapter(fake, {
    transcribeAudio: async () => ({
      ok: false,
      code: 'too_long',
      userMessage: '飞书自带语音识别仅支持 60 秒以内语音（当前约 80 秒）',
    }),
  });
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();

  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_audio_fail',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'fk_fail', duration: 80_000 }),
      }),
    ),
  );

  await waitFor(() => fake.createCalls.length === 1);
  assert.equal(received.length, 0);
  assert.equal(fake.reactionDeleteCalls.length, 1);
  assert.equal(fake.reactionDeleteCalls[0].path.reaction_id, 'rx_1');
  const cardJson = cardContent(fake.createCalls[0]);
  assert.ok(cardJson.includes('语音转写失败'));
  assert.ok(cardJson.includes('60 秒以内语音'));
  await adapter.stop();
});

test('audio transcription failure logs code and detail via onLog', async () => {
  const fake = makeFakeSdk({
    resource: async () => Buffer.from('ogg-bytes'),
  });
  const logs: string[] = [];
  const adapter = makeAdapter(fake, {
    onLog: (message) => {
      logs.push(message);
    },
    transcribeAudio: async () => ({
      ok: false,
      code: 'asr_failed',
      userMessage: '语音转写失败，请稍后重试或改用文字消息。',
      detail: 'HTTP 500 target=batch',
    }),
  });
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();

  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_audio_log',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'fk_log', duration: 2000 }),
      }),
    ),
  );

  await waitFor(() => fake.createCalls.length === 1);
  assert.equal(received.length, 0);
  const failureLog = logs.find((line) => line.includes('voice transcription failed'));
  assert.ok(failureLog, 'expected a voice transcription failure log entry');
  assert.match(failureLog, /code=asr_failed/);
  assert.match(failureLog, /detail=HTTP 500 target=batch/);
  await adapter.stop();
});

test('addReaction / removeReaction are best-effort and never throw', async () => {
  const ok = makeFakeSdk();
  const adapter = makeAdapter(ok);
  const reactionId = await adapter.addReaction('om_msg', 'Typing');
  assert.equal(reactionId, 'rx_1');
  assert.deepEqual(ok.reactionCreateCalls[0], {
    path: { message_id: 'om_msg' },
    data: { reaction_type: { emoji_type: 'Typing' } },
  });
  await adapter.removeReaction('om_msg', reactionId!);
  assert.deepEqual(ok.reactionDeleteCalls[0], {
    path: { message_id: 'om_msg', reaction_id: 'rx_1' },
  });

  const failing = makeFakeSdk({ reactionCreateError: true, reactionDeleteError: true });
  const failingAdapter = makeAdapter(failing);
  const missing = await failingAdapter.addReaction('om_msg');
  assert.equal(missing, null);
  await failingAdapter.removeReaction('om_msg', 'rx_missing');
  assert.equal(failing.reactionDeleteCalls.length, 1);
});

test('parent_id quote context is prefixed, truncated, and failures are swallowed', async () => {
  const fake = makeFakeSdk({
    getMessage: async (payload) => {
      const id = payload.path.message_id;
      if (id === 'om_parent') {
        return {
          code: 0,
          data: {
            items: [
              { msg_type: 'text', body: { content: JSON.stringify({ text: '昨天的部署计划是什么' }) } },
            ],
          },
        };
      }
      if (id === 'om_parent_long') {
        return {
          code: 0,
          data: {
            items: [
              { msg_type: 'text', body: { content: JSON.stringify({ text: '长'.repeat(400) }) } },
            ],
          },
        };
      }
      throw new Error('read message denied');
    },
  });
  const adapter = makeAdapter(fake);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1']!;

  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_reply_1',
        message_type: 'text',
        content: JSON.stringify({ text: '请继续' }),
        parent_id: 'om_parent',
      }),
    ),
  );
  await waitFor(() => received.length === 1);
  assert.equal(received[0].text, '[引用回复：“昨天的部署计划是什么”]\n\n请继续');
  assert.equal(fake.getCalls[0].path.message_id, 'om_parent');

  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_reply_2',
        message_type: 'text',
        content: JSON.stringify({ text: '继续' }),
        parent_id: 'om_parent_long',
      }),
    ),
  );
  await waitFor(() => received.length === 2);
  assert.ok(received[1].text.startsWith('[引用回复：“'));
  assert.ok(received[1].text.includes('…”]\n\n继续'));
  assert.ok(!received[1].text.includes('长'.repeat(301)));

  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_reply_3',
        message_type: 'text',
        content: JSON.stringify({ text: '无引用前缀' }),
        parent_id: 'om_parent_denied',
      }),
    ),
  );
  await waitFor(() => received.length === 3);
  assert.equal(received[2].text, '无引用前缀');
  await adapter.stop();
});

test('merge_forward extracts readable summaries instead of being silently dropped', async () => {
  const fake = makeFakeSdk({
    getMessage: async () => ({
      code: 0,
      data: {
        items: [
          { msg_type: 'text', body: { content: JSON.stringify({ text: '第一条消息' }) } },
          { msg_type: 'image', body: { content: '' } },
          {
            msg_type: 'file',
            body: { content: JSON.stringify({ file_key: 'fk', file_name: 'doc.pdf' }) },
          },
        ],
      },
    }),
  });
  const adapter = makeAdapter(fake);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_forward_1',
        message_type: 'merge_forward',
        content: JSON.stringify({ message_id: 'om_forward_inner' }),
      }),
    ),
  );
  await waitFor(() => received.length === 1);
  assert.equal(fake.getCalls[0].path.message_id, 'om_forward_inner');
  assert.ok(received[0].text.startsWith('[合并转发消息]'));
  assert.ok(received[0].text.includes('第一条消息'));
  assert.ok(received[0].text.includes('[图片]'));
  assert.ok(received[0].text.includes('[文件：doc.pdf]'));
  await adapter.stop();
});

test('unsupported message types get a friendly notice card instead of silent return', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const received: IncomingChannelMessage[] = [];
  adapter.onMessage((message) => {
    received.push(message);
  });
  await adapter.start();
  const handler = fake.getHandles()['im.message.receive_v1']!;
  await Promise.resolve(
    handler(
      receiveEvent({
        message_id: 'om_sticker_1',
        message_type: 'sticker',
        content: JSON.stringify({ file_key: 'sticker_fk' }),
      }),
    ),
  );
  await waitFor(() => fake.createCalls.length === 1);
  assert.equal(received.length, 0);
  const cardJson = cardContent(fake.createCalls[0]);
  assert.ok(cardJson.includes('暂不支持'));
  assert.ok(cardJson.includes('sticker'));
  assert.ok(cardJson.includes('文字、语音、图片或文件'));
  await adapter.stop();
});

test('multi-chunk cards attach buttons only to the last chunk and use dynamic width modes', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const longMarkdown = Array.from(
    { length: 30 },
    (_, i) => `第 ${i} 行内容 ${'x'.repeat(20)}`,
  ).join('\n');
  const buttons: IMCardButton[] = [
    {
      key: 'A',
      label: '选 A',
      replyText: 'a',
      primary: true,
      value: { kind: 'decision', choice: 'A', replyText: 'a' },
    },
  ];

  await adapter.sendMarkdownCard('oc_chat', '长报告', longMarkdown, { maxLen: 200, buttons });
  assert.ok(fake.createCalls.length > 1);
  const cards = fake.createCalls.map(
    (call) => JSON.parse(cardContent(call)) as Record<string, unknown>,
  );
  cards.forEach((card, index) => {
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    const hasButtons = elements.some((element) => element.tag === 'column_set');
    assert.equal(hasButtons, index === cards.length - 1, `chunk ${index} button placement`);
    if (index === cards.length - 1) {
      assert.notEqual((card.config as Record<string, unknown>).width_mode, 'compact');
    }
  });

  const shortBefore = fake.createCalls.length;
  await adapter.sendMarkdownCard('oc_chat', '短消息', '你好', {});
  const shortCard = JSON.parse(cardContent(fake.createCalls[shortBefore])) as Record<string, unknown>;
  assert.equal((shortCard.config as Record<string, unknown>).width_mode, 'compact');

  const patchStart = fake.patchCalls.length;
  const createStart = fake.createCalls.length;
  await adapter.updateMarkdownCard('om_existing_card', '长报告', longMarkdown, {
    chatId: 'oc_chat',
    maxLen: 200,
    buttons,
  });
  assert.equal(fake.patchCalls.length, patchStart + 1);
  const patchedCard = JSON.parse(cardContent(fake.patchCalls[patchStart])) as Record<string, unknown>;
  const patchedElements = (patchedCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.ok(!patchedElements.some((element) => element.tag === 'column_set'));

  const appended = fake.createCalls.slice(createStart);
  assert.ok(appended.length > 0);
  appended.forEach((call, index) => {
    const card = JSON.parse(cardContent(call)) as Record<string, unknown>;
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    const hasButtons = elements.some((element) => element.tag === 'column_set');
    assert.equal(hasButtons, index === appended.length - 1, 'appended buttons only on last chunk');
  });
});

test('card callbacks accept choice-or-key payloads and confirm buttons', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const events: Array<Record<string, unknown>> = [];
  adapter.onCardAction(async (event) => {
    events.push({ ...event });
    if (event.value.kind === 'confirm') {
      return { toast: { type: 'success', content: '已确认' } };
    }
  });
  await adapter.start();
  const handler = fake.getHandles()['card.action.trigger']!;
  const decisionMarkdown = ['### 待决策', '- A. 一', '- B. 二'].join('\n');
  const sent = await adapter.sendMarkdownCard('oc_chat', '决策', decisionMarkdown);
  const sentCardId = sent.messageId;

  const decisionResult = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sentCardId, open_chat_id: 'oc_chat' },
      action: { value: { kind: 'decision', choice: 'B', replyText: 'b' } },
    }),
  )) as Record<string, unknown>;
  assert.deepEqual(decisionResult.toast, { type: 'success', content: '已选择 B' });
  const updated = decisionResult.card as { type: string; data: Record<string, unknown> };
  const elements = (updated.data.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.match(String(elements[0].content), /已选择：\*\*B\*\*/);

  const confirmResult = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sentCardId, open_chat_id: 'oc_chat' },
      action: { value: { kind: 'confirm', key: 'confirm', choice: '继续', replyText: '继续' } },
    }),
  )) as Record<string, unknown>;
  assert.deepEqual(confirmResult.toast, { type: 'success', content: '已确认' });
  assert.equal(events.length, 2);
  assert.equal(events[1].value && (events[1].value as Record<string, unknown>).kind, 'confirm');
  await adapter.stop();
});

test('createReplyStream uses CardKit 2.0 native streaming and writes the final dynamic card', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.start();
  const stream = adapter.createReplyStream({
    chatId: 'oc_chat',
    title: '助手',
    throttleMs: 1,
  });

  const messageId = await stream.start('开头');
  assert.ok(messageId);
  assert.equal(fake.cardCreateCalls.length, 1);
  const initial = JSON.parse(fake.cardCreateCalls[0].data.data) as Record<string, unknown>;
  assert.equal(initial.schema, '2.0');
  assert.equal(
    (initial.config as Record<string, unknown>).streaming_mode,
    true,
    'initial streaming card must enable streaming_mode',
  );
  const startMessage = fake.createCalls[0];
  assert.equal(startMessage.data.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(startMessage.data.content), {
    type: 'card',
    data: { card_id: 'card_1' },
  });

  stream.pushDelta('开头 + 更多');
  await waitFor(() => fake.cardElementCalls.length >= 1);
  assert.equal(fake.cardElementCalls.at(-1)?.data.content, '开头 + 更多');
  assert.equal(fake.cardElementCalls.at(-1)?.path.card_id, 'card_1');
  assert.equal(fake.cardElementCalls.at(-1)?.path.element_id, 'stream_md');

  const buttons: IMCardButton[] = [
    {
      key: 'A',
      label: '选 A',
      replyText: 'a',
      value: { kind: 'decision', choice: 'A', replyText: 'a' },
    },
  ];
  await stream.finish('最终结果\n```ts\nconst a = 1;\n```', {
    title: '任务结果',
    statusTag: '已完成',
    buttons,
  });

  assert.equal(fake.cardSettingsCalls.length, 1);
  const settings = JSON.parse(fake.cardSettingsCalls[0].data.settings) as {
    config: { streaming_mode: boolean };
  };
  assert.equal(settings.config.streaming_mode, false);
  assert.equal(fake.cardUpdateCalls.length, 1);
  const finalCard = JSON.parse(fake.cardUpdateCalls[0].data.card.data) as Record<string, unknown>;
  assert.equal(finalCard.schema, '2.0');
  assert.equal((finalCard.config as Record<string, unknown>).width_mode, 'fill');
  const header = finalCard.header as Record<string, unknown>;
  assert.deepEqual(header.title, { tag: 'plain_text', content: '任务结果' });
  const finalElements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.ok(finalElements.some((element) => element.tag === 'column_set'));
  assert.equal(stream.getMessageId(), messageId);
  await adapter.stop();
});

test('createReplyStream degrades seamlessly to patched interactive cards when CardKit is unavailable', async () => {
  const fake = makeFakeSdk({ noCardKit: true });
  const adapter = makeAdapter(fake);
  await adapter.start();
  const stream = adapter.createReplyStream({
    chatId: 'oc_chat',
    title: '助手',
    throttleMs: 1,
  });

  const messageId = await stream.start('降级开头');
  assert.ok(messageId);
  assert.equal(fake.createCalls.length, 1);
  const fallbackCard = JSON.parse(cardContent(fake.createCalls[0])) as Record<string, unknown>;
  assert.equal(fallbackCard.schema, '2.0');
  assert.equal((fallbackCard.config as Record<string, unknown>).width_mode, 'compact');

  stream.pushDelta('降级更新');
  await waitFor(() => fake.patchCalls.length >= 1);
  const patched = JSON.parse(cardContent(fake.patchCalls.at(-1)!)) as Record<string, unknown>;
  assert.equal(patched.schema, '2.0');
  const patchedElements = (patched.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(patchedElements[0].content, '降级更新');

  await stream.finish('最终降级结果', { title: '任务结果', statusTag: '已完成' });
  const finalPatch = JSON.parse(cardContent(fake.patchCalls.at(-1)!)) as Record<string, unknown>;
  assert.equal(finalPatch.schema, '2.0');
  const finalElements = (finalPatch.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.match(String(finalElements[0].content), /最终降级结果/);
  assert.equal(stream.getMessageId(), messageId);
  await adapter.stop();
});

test('sendMarkdownCard and updateMarkdownCard render folded trace panel and footnote on the final card', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.sendMarkdownCard('oc_chat', '', '完成', {
    traceSteps: ['调用工具：read_file', '调用工具：edit_file'],
    toolCallCount: 2,
    durationMs: 6200,
    footnote: 'Commander · super-agent (dev) · 6.2s',
  });
  const card = JSON.parse(cardContent(fake.createCalls[0])) as Record<string, unknown>;
  assert.equal(card.header, undefined);
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements[0]?.tag, 'markdown');
  assert.equal(elements[1]?.tag, 'collapsible_panel');
  assert.equal(elements[1]?.expanded, false);
  assert.equal(
    ((elements[1]?.header as { title: Record<string, unknown> }).title as Record<string, unknown>)
      .content,
    '处理轨迹 · 2 次工具调用 · 6.2s',
  );
  assert.equal(elements[2]?.tag, 'markdown');
  assert.match(String(elements[2]?.content), /Commander · super-agent \(dev\) · 6\.2s/);

  const patchStart = fake.patchCalls.length;
  await adapter.updateMarkdownCard('om_card_trace', '', '更新完成', {
    chatId: 'oc_chat',
    steps: ['分析问题', '给出结论'],
    durationMs: 3100,
    footnote: 'Commander · super-agent · 3.1s',
  });
  const patched = JSON.parse(cardContent(fake.patchCalls[patchStart])) as Record<string, unknown>;
  assert.equal(patched.header, undefined);
  const patchedElements = (patched.body as { elements: Array<Record<string, unknown>> }).elements;
  const panel = patchedElements.find((element) => element.tag === 'collapsible_panel');
  assert.ok(panel);
  assert.equal(panel?.expanded, false);
  assert.equal(
    ((panel?.header as { title: Record<string, unknown> }).title as Record<string, unknown>)
      .content,
    '处理轨迹 · 2 步 · 3.1s',
  );
  assert.ok(
    patchedElements.some(
      (element) =>
        element.tag === 'markdown' &&
        String(element.content).includes('Commander · super-agent · 3.1s'),
    ),
  );
});

test('createReplyStream exposes throttled pushProgress and renders the folded trace on finish', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.start();
  const stream = adapter.createReplyStream({
    chatId: 'oc_chat',
    title: '鹈鹕助理 · 生成中',
    throttleMs: 5,
  });

  await stream.start('');
  assert.equal(typeof stream.pushProgress, 'function');
  stream.pushProgress?.('思考中');
  stream.pushProgress?.('正在调用工具：read_file');
  await waitFor(() => fake.cardElementCalls.length >= 1);
  assert.equal(
    fake.cardElementCalls.at(-1)?.data.content,
    "<font color='grey'>正在读取文件…</font>",
  );

  await stream.finish('最终正文', {
    title: '',
    traceSteps: ['调用工具：read_file'],
    toolCallCount: 1,
    durationMs: 2000,
    footnote: 'Commander · super-agent (dev) · 2.0s',
  });
  const finalCard = JSON.parse(fake.cardUpdateCalls[0].data.card.data) as Record<string, unknown>;
  assert.equal(finalCard.header, undefined);
  const elements = (finalCard.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements[0]?.content, '最终正文');
  assert.equal(elements[1]?.tag, 'collapsible_panel');
  assert.equal(elements[1]?.expanded, false);
  assert.ok(
    elements.some(
      (element) =>
        element.tag === 'markdown' &&
        String(element.content).includes('Commander · super-agent (dev) · 2.0s'),
    ),
  );
  await adapter.stop();
});

test('extractDecisionOptions parses numeric 1-4 formats and recommendation markers', () => {
  const markdown = [
    '### 待决策',
    '1. 先发卡片 [推荐]',
    '2）一次性发完整卡片',
    '- 3. 只回文本',
    '**4.** 暂不处理',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(markdown), [
    { key: '1', label: '选 1（推荐）', replyText: '1', primary: true },
    { key: '2', label: '选 2', replyText: '2', primary: false },
    { key: '3', label: '选 3', replyText: '3', primary: false },
    { key: '4', label: '选 4', replyText: '4', primary: false },
  ]);

  const markerVariants = [
    '**待决策**',
    '1) A 方案 【推荐】',
    '* 2. B 方案 (推荐)',
    '3、C 方案（推荐）',
    '4. D 方案',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(markerVariants), [
    { key: '1', label: '选 1（推荐）', replyText: '1', primary: true },
    { key: '2', label: '选 2（推荐）', replyText: '2', primary: true },
    { key: '3', label: '选 3（推荐）', replyText: '3', primary: true },
    { key: '4', label: '选 4', replyText: '4', primary: false },
  ]);
});

test('extractDecisionOptions keeps A-D letter options backwards compatible', () => {
  const markdown = [
    '### 待决策',
    '- **A [推荐]**：先发卡片再补按钮',
    '- **B**：一次性发完整卡片',
    '- **C**：只回文本',
    '- **D**：先不处理',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(markdown), [
    { key: 'A', label: '选 A（推荐）', replyText: 'a', primary: true },
    { key: 'B', label: '选 B', replyText: 'b', primary: false },
    { key: 'C', label: '选 C', replyText: 'c', primary: false },
    { key: 'D', label: '选 D', replyText: 'd', primary: false },
  ]);
});

test('extractDecisionOptions ignores ordinary ordered lists outside the 待决策 block', () => {
  const markdown = [
    '### 执行计划',
    '1. 读取需求',
    '2) 修改代码',
    '- 3. 运行测试',
    '**4.** 提交结果',
    '',
    '### 备注',
    '1. 这里不是决策',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(markdown), []);
  assert.deepEqual(extractDecisionOptions('正文\n1. 第一项\n2. 第二项'), []);
});

test('extractDecisionOptions de-duplicates mixed numeric/letter keys in order', () => {
  const markdown = [
    '待决策：',
    '1. 方案一',
    'A. 方案甲',
    '1. 重复方案一',
    'B. 方案乙',
    '2. 重复方案二',
    'C. 方案丙',
    'D. 方案丁',
  ].join('\n');
  assert.deepEqual(
    extractDecisionOptions(markdown).map((option) => option.key),
    ['1', 'A', 'B', '2'],
  );
});

test('numeric decision buttons render with replyText 1-4 and primary recommendation style', () => {
  const markdown = ['**待决策**', '1. 方案一 [推荐]', '2. 方案二'].join('\n');
  const buttons = buildFeishuDecisionButtons(markdown);
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((button) => ({
      key: button.key,
      label: button.label,
      replyText: button.replyText,
      primary: Boolean(button.primary),
      value: button.value,
    })),
    [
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
        primary: false,
        value: { action: 'decision', key: '2', choice: '2', replyText: '2' },
      },
    ],
  );

  const card = buildFeishuMarkdownCard('待决策', markdown, 'blue', { buttons });
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const row = elements[elements.length - 1] as {
    tag: string;
    columns: Array<{ elements: Array<Record<string, unknown>> }>;
  };
  assert.equal(row.tag, 'column_set');
  const first = row.columns[0]?.elements[0] as Record<string, unknown>;
  assert.equal(first.type, 'primary');
  assert.deepEqual(first.text, { tag: 'plain_text', content: '选 1（推荐）' });
  assert.deepEqual(first.behaviors, [
    { type: 'callback', value: { action: 'decision', key: '1', choice: '1', replyText: '1' } },
  ]);
  const second = row.columns[1]?.elements[0] as Record<string, unknown>;
  assert.equal(second.type, 'default');
  assert.deepEqual(second.text, { tag: 'plain_text', content: '选 2' });
  assert.deepEqual(second.behaviors, [
    { type: 'callback', value: { action: 'decision', key: '2', choice: '2', replyText: '2' } },
  ]);
});

test('numeric decision button click updates the cached card and replies as 1-4', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const events: Array<Record<string, unknown>> = [];
  adapter.onCardAction(async (event) => {
    events.push({ ...event });
  });
  await adapter.start();
  const handler = fake.getHandles()['card.action.trigger']!;

  const decisionMarkdown = [
    '### 待决策',
    '1. 先发卡片 [推荐]',
    '2）一次性发完整卡片',
    '- 3. 只回文本',
    '**4.** 暂不处理',
  ].join('\n');
  const sent = await adapter.sendMarkdownCard('oc_chat', '决策', decisionMarkdown);

  const result = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sent.messageId, open_chat_id: 'oc_chat' },
      action: {
        value: { action: 'decision', key: '1', choice: '1', replyText: '1' },
      },
    }),
  )) as Record<string, unknown>;

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].value, { action: 'decision', key: '1', choice: '1', replyText: '1' });
  assert.deepEqual(result.toast, { type: 'success', content: '已选择 1' });
  const updated = result.card as { type: string; data: Record<string, unknown> };
  assert.equal(updated.type, 'raw');
  const elements = (updated.data.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1, 'updated card must not re-render buttons');
  assert.match(String(elements[0].content), /已选择：\*\*1（推荐）\*\*/);

  // Non-recommended numeric option echoes plain digit.
  const plainResult = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sent.messageId, open_chat_id: 'oc_chat' },
      action: { value: { action: 'decision', key: '2', choice: '2', replyText: '2' } },
    }),
  )) as Record<string, unknown>;
  assert.deepEqual(plainResult.toast, { type: 'success', content: '已选择 2' });
  const plainUpdated = plainResult.card as { type: string; data: Record<string, unknown> };
  const plainElements = (plainUpdated.data.body as { elements: Array<Record<string, unknown>> })
    .elements;
  assert.match(String(plainElements[0].content), /已选择：\*\*2\*\*/);
  await adapter.stop();
});

test('card.action.trigger routes queue_cancel/queue_interrupt structurally without decision fallback', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const events: Array<Record<string, unknown>> = [];
  let nextResult: Record<string, unknown> | undefined;
  adapter.onCardAction(async (event) => {
    events.push({ ...event });
    return nextResult as never;
  });
  await adapter.start();
  const handler = fake.getHandles()['card.action.trigger']!;

  // Cache a decision card under the same message id to prove queue actions
  // never fall into the "已选择 X" card rewrite fallback.
  const decisionMarkdown = ['### 待决策', '- A. 一', '- B. 二'].join('\n');
  const sent = await adapter.sendMarkdownCard('oc_chat', '决策', decisionMarkdown);
  const createsBefore = fake.createCalls.length;
  const patchesBefore = fake.patchCalls.length;

  nextResult = { toast: { type: 'success', content: '已取消排队' } };
  const cancelResult = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sent.messageId, open_chat_id: 'oc_chat' },
      action: {
        value: {
          action: 'queue_cancel',
          key: 'queue_cancel',
          replyText: '取消排队',
          sessionId: 'sess_1',
          queueItemId: 'q_1',
        },
      },
    }),
  )) as Record<string, unknown>;

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].value, {
    action: 'queue_cancel',
    key: 'queue_cancel',
    replyText: '取消排队',
    sessionId: 'sess_1',
    queueItemId: 'q_1',
  });
  assert.deepEqual(cancelResult.toast, { type: 'success', content: '已取消排队' });
  assert.equal(cancelResult.card, undefined, 'queue action must not rewrite as decision card');
  assert.equal(fake.createCalls.length, createsBefore);
  assert.equal(fake.patchCalls.length, patchesBefore);

  nextResult = {
    toast: { type: 'success', content: '已插队执行' },
    updatedMarkdown: '正在插队处理中…',
  };
  const interruptResult = (await Promise.resolve(
    handler({
      operator: { open_id: 'ou_clicker' },
      context: { open_message_id: sent.messageId, open_chat_id: 'oc_chat' },
      action: {
        value: {
          action: 'queue_interrupt',
          key: 'queue_interrupt',
          replyText: '插队执行',
          sessionId: 'sess_1',
          queueItemId: 'q_1',
        },
      },
    }),
  )) as Record<string, unknown>;
  assert.equal(events.length, 2);
  assert.equal(
    (events[1].value as Record<string, unknown>).action,
    'queue_interrupt',
  );
  assert.deepEqual(interruptResult.toast, { type: 'success', content: '已插队执行' });
  const card = interruptResult.card as { type: string; data: Record<string, unknown> };
  assert.equal(card.type, 'raw');
  const elements = (card.data.body as { elements: Array<Record<string, unknown>> }).elements;
  assert.equal(elements.length, 1);
  assert.equal(elements[0]?.content, '正在插队处理中…');
  assert.ok(!elements.some((e) => e.tag === 'column_set'), 'queue buttons must be removed');
  await adapter.stop();
});

test('queue action without a registered handler returns an info toast and no card', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  await adapter.start();
  const handler = fake.getHandles()['card.action.trigger']!;
  const result = (await Promise.resolve(
    handler({
      context: { open_message_id: 'om_queue', open_chat_id: 'oc_chat' },
      action: {
        value: { action: 'queue_interrupt', sessionId: 's1', queueItemId: 'q1' },
      },
    }),
  )) as Record<string, unknown>;
  assert.deepEqual(result.toast, { type: 'info', content: '该操作暂不支持' });
  assert.equal(result.card, undefined);
  await adapter.stop();
});

test('sendMarkdownCard with replyToMessageId replies to the original message', async () => {
  const fake = makeFakeSdk();
  const adapter = makeAdapter(fake);
  const sent = await adapter.sendMarkdownCard('oc_chat', '', '已加入队列', {
    replyToMessageId: 'om_origin_1',
  });
  assert.ok(sent.messageId.startsWith('om_reply_'));
  assert.equal(fake.createCalls.length, 0);
  assert.equal(fake.replyCalls.length, 1);
  assert.equal(fake.replyCalls[0]?.path.message_id, 'om_origin_1');
  assert.equal(fake.replyCalls[0]?.data.msg_type, 'interactive');
  const card = JSON.parse(fake.replyCalls[0]?.data.content ?? '{}') as Record<string, unknown>;
  assert.equal(card.schema, '2.0');
  assert.equal(card.header, undefined);
});

/* ============================================================
   sendFile: native image messages, degradation, API errors
   ============================================================ */

test('isFeishuNativeImageFile recognizes documented image extensions case-insensitively', () => {
  for (const name of ['a.jpg', 'B.JPEG', 'c.png', 'd.webp', 'e.gif', 'f.bmp', 'g.ico', 'h.tiff']) {
    assert.equal(isFeishuNativeImageFile(name), true, name);
  }
  assert.equal(isFeishuNativeImageFile('report.pdf'), false);
  assert.equal(isFeishuNativeImageFile('note.txt'), false);
});

test('extractFeishuApiError prefers response.data code/msg over generic Axios message', () => {
  const err = Object.assign(new Error('Request failed with status code 400'), {
    response: { data: { code: 99991663, msg: 'invalid param' } },
  });
  const extracted = extractFeishuApiError(err);
  assert.ok(extracted.includes('99991663'));
  assert.ok(extracted.includes('invalid param'));
  assert.ok(!extracted.includes('Request failed with status code 400'));
  assert.equal(extractFeishuApiError(new Error('plain failure')), 'plain failure');
});

test('sendFile uploads non-image files via im.file.create and msg_type file', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-file-'));
  try {
    const filePath = path.join(dir, 'report.txt');
    await fs.promises.writeFile(filePath, 'hello');
    const fake = makeFakeSdk();
    const adapter = makeAdapter(fake);
    const res = await adapter.sendFile('oc_chat', filePath);
    assert.ok(res.messageId.startsWith('om_sent_'));
    assert.equal(fake.imageCreateCalls.length, 0);
    assert.equal(fake.fileCreateCalls.length, 1);
    assert.equal(fake.fileCreateCalls[0]?.data.file_name, 'report.txt');
    const create = fake.createCalls.at(-1);
    assert.equal(create?.data.msg_type, 'file');
    const content = JSON.parse(create?.data.content ?? '{}') as { file_key?: string };
    assert.ok(content.file_key);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendFile sends small images natively via im.image.create + msg_type image', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-img-'));
  try {
    const imagePath = path.join(dir, 'Photo.PNG');
    await fs.promises.writeFile(imagePath, Buffer.from('fake-png-bytes'));
    const fake = makeFakeSdk();
    const adapter = makeAdapter(fake);
    const res = await adapter.sendFile('oc_chat', imagePath);
    assert.ok(res.messageId.startsWith('om_sent_'));
    assert.equal(fake.imageCreateCalls.length, 1);
    assert.equal(fake.imageCreateCalls[0]?.data.image_type, 'message');
    assert.equal(fake.fileCreateCalls.length, 0);
    const create = fake.createCalls.at(-1);
    assert.equal(create?.data.msg_type, 'image');
    const content = JSON.parse(create?.data.content ?? '{}') as { image_key?: string };
    assert.ok(content.image_key);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendFile degrades to im.file.create when image upload fails and logs the real code', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-img-'));
  try {
    const imagePath = path.join(dir, 'shot.png');
    await fs.promises.writeFile(imagePath, Buffer.from('fake-png-bytes'));
    const apiError = Object.assign(new Error('Request failed with status code 400'), {
      response: { data: { code: 234001, msg: 'image size invalid' } },
    });
    const fake = makeFakeSdk({ imageCreateError: apiError });
    const logs: string[] = [];
    const adapter = makeAdapter(fake, { onLog: (message) => logs.push(message) });
    const res = await adapter.sendFile('oc_chat', imagePath);
    assert.ok(res.messageId.startsWith('om_sent_'));
    assert.equal(fake.imageCreateCalls.length, 1);
    assert.equal(fake.fileCreateCalls.length, 1);
    assert.equal(fake.createCalls.at(-1)?.data.msg_type, 'file');
    const logText = logs.join('\n');
    assert.ok(logText.includes('degrading to file upload'));
    assert.ok(logText.includes('234001'));
    assert.ok(logText.includes('image size invalid'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendFile degrades to file message when image message create fails', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-img-'));
  try {
    const imagePath = path.join(dir, 'shot.jpg');
    await fs.promises.writeFile(imagePath, Buffer.from('fake-jpg-bytes'));
    const fake = makeFakeSdk({
      messageCreateError: (payload) =>
        payload.data.msg_type === 'image'
          ? Object.assign(new Error('Request failed with status code 500'), {
              response: { data: { code: 230099, msg: 'image message blocked' } },
            })
          : null,
    });
    const logs: string[] = [];
    const adapter = makeAdapter(fake, { onLog: (message) => logs.push(message) });
    const res = await adapter.sendFile('oc_chat', imagePath);
    assert.ok(res.messageId.startsWith('om_sent_'));
    assert.equal(fake.imageCreateCalls.length, 1);
    assert.equal(fake.fileCreateCalls.length, 1);
    assert.equal(fake.createCalls.at(-1)?.data.msg_type, 'file');
    assert.ok(logs.join('\n').includes('230099'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendFile sends images over 10 MB directly as file attachments', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-img-'));
  try {
    const imagePath = path.join(dir, 'huge.png');
    const handle = await fs.promises.open(imagePath, 'w');
    try {
      await handle.truncate(10 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    const fake = makeFakeSdk();
    const adapter = makeAdapter(fake);
    const res = await adapter.sendFile('oc_chat', imagePath);
    assert.ok(res.messageId.startsWith('om_sent_'));
    assert.equal(fake.imageCreateCalls.length, 0);
    assert.equal(fake.fileCreateCalls.length, 1);
    assert.equal(fake.createCalls.at(-1)?.data.msg_type, 'file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendFile surfaces Feishu business error code/message when file upload fails', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-feishu-file-'));
  try {
    const filePath = path.join(dir, 'report.pdf');
    await fs.promises.writeFile(filePath, 'pdf-bytes');
    const fake = makeFakeSdk({
      fileCreateError: Object.assign(new Error('Request failed with status code 400'), {
        response: { data: { code: 99991663, msg: 'file upload rejected' } },
      }),
    });
    const adapter = makeAdapter(fake);
    await assert.rejects(
      () => adapter.sendFile('oc_chat', filePath),
      (err: Error) => {
        assert.ok(err.message.includes('99991663'));
        assert.ok(err.message.includes('file upload rejected'));
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
