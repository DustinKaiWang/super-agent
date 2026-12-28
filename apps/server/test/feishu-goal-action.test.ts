import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import {
  ChannelManager,
  type GoalActionHandler,
  type GoalAttentionNotification,
  type GoalCardActionType,
} from '../src/channels/channel-manager.ts';
import type {
  ChannelCardActionHandler,
  ChannelMessageHandler,
  ChannelRuntimeState,
  ChannelSendResult,
  ChannelStateChangeHandler,
  IMCardActionEvent,
  IMCardActionResult,
  IMChannelAdapter,
  IncomingChannelMessage,
  MarkdownCardOptions,
} from '../src/channels/types.ts';
import { SuperAgentDb } from '../src/db.ts';
import type { Orchestrator } from '../src/orchestrator.ts';

class FakeAdapter implements IMChannelAdapter {
  readonly id = 'feishu';
  private state: ChannelRuntimeState = {
    state: 'disconnected',
    lastError: null,
    connectedAt: null,
  };
  private readonly messageHandlers: ChannelMessageHandler[] = [];
  private readonly stateHandlers: ChannelStateChangeHandler[] = [];
  private readonly cardActionHandlers: ChannelCardActionHandler[] = [];
  readonly cards: Array<{
    chatId: string;
    title: string;
    markdown: string;
    opts?: MarkdownCardOptions;
    messageId: string;
  }> = [];
  private seq = 0;

  async start(): Promise<void> {
    this.state = {
      state: 'connected',
      lastError: null,
      connectedAt: new Date().toISOString(),
    };
    for (const handler of [...this.stateHandlers]) handler({ ...this.state });
  }

  async stop(): Promise<void> {
    this.state = { state: 'disconnected', lastError: null, connectedAt: null };
  }

  getRuntimeState(): ChannelRuntimeState {
    return { ...this.state };
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.messageHandlers.push(handler);
  }

  onStateChange(handler: ChannelStateChangeHandler): void {
    this.stateHandlers.push(handler);
  }

  onCardAction(handler: ChannelCardActionHandler): void {
    this.cardActionHandlers.push(handler);
  }

  async emitMessage(message: IncomingChannelMessage): Promise<void> {
    for (const handler of [...this.messageHandlers]) await handler(message);
  }

  async emitCardAction(event: IMCardActionEvent): Promise<IMCardActionResult | void> {
    return this.cardActionHandlers[0]?.(event);
  }

  async sendMarkdownCard(
    chatId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult> {
    const messageId = `om_card_${++this.seq}`;
    this.cards.push({ chatId, title, markdown, opts, messageId });
    return { messageId };
  }

  async updateMarkdownCard(messageId: string): Promise<ChannelSendResult> {
    return { messageId };
  }

  async sendText(): Promise<ChannelSendResult> {
    return { messageId: `om_text_${++this.seq}` };
  }
}

class FakeOrchestrator {
  onTurnFinished(): () => void {
    return () => {};
  }
  onOperatorWarning(): () => void {
    return () => {};
  }
  onTurnDelta(): () => void {
    return () => {};
  }
}

const OWNER_OPEN_ID = 'ou_owner';
const OWNER_CHAT_ID = 'chat_owner';

async function setup(options: { bindOwner?: boolean } = {}) {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = new FakeOrchestrator();
  let adapter: FakeAdapter | null = null;
  const manager = new ChannelManager({
    db,
    orchestrator: orchestrator as unknown as Orchestrator,
    uploadsDir: os.tmpdir(),
    broadcast: () => {},
    createFeishuAdapter: () => {
      adapter = new FakeAdapter();
      return adapter;
    },
    streamThrottleMs: 1,
  });
  await manager.updateFeishuConfig({
    enabled: true,
    appId: 'cli_test',
    appSecret: 'sec_test',
  });
  assert.ok(adapter, 'fake adapter should be created when enabled');
  const fakeAdapter = adapter as FakeAdapter;
  if (options.bindOwner !== false) {
    const code = manager.getFeishuStatus().pairingCode;
    assert.ok(code, 'pairing code should be available');
    await fakeAdapter.emitMessage({
      channel: 'feishu',
      messageId: 'om_bind_1',
      chatId: OWNER_CHAT_ID,
      chatType: 'p2p',
      senderId: OWNER_OPEN_ID,
      text: `/bind ${code}`,
      receivedAt: new Date().toISOString(),
    });
  }
  return { db, manager, adapter: fakeAdapter };
}

let actionMessageSeq = 0;
function goalActionEvent(
  value: Record<string, unknown>,
  overrides: Partial<IMCardActionEvent> = {},
): IMCardActionEvent {
  return {
    channel: 'feishu',
    openId: OWNER_OPEN_ID,
    chatId: OWNER_CHAT_ID,
    messageId: `om_goal_${++actionMessageSeq}`,
    value,
    ...overrides,
  };
}

test('notifyGoalAttention sends structured goal_action buttons for waiting_human and ready_to_merge', async () => {
  const { manager, adapter } = await setup();
  const before = adapter.cards.length;

  const waiting: GoalAttentionNotification = {
    goalId: 'goal_wait_1',
    projectId: 'project_1',
    title: '实现飞书长程任务卡片交互',
    kind: 'waiting_human',
    summary: '已完成第一阶段，等待人工确认后继续。',
  };
  const waitingResult = await manager.notifyGoalAttention(waiting);
  assert.deepEqual(waitingResult, { sent: true });
  const waitingCard = adapter.cards[before];
  assert.ok(waitingCard, 'waiting_human notification should send a card');
  assert.equal(waitingCard.chatId, OWNER_CHAT_ID);
  assert.ok(waitingCard.markdown.includes('长程任务待确认'));
  assert.ok(waitingCard.markdown.includes(waiting.title));
  assert.ok(waitingCard.markdown.includes(waiting.summary));
  const waitingButtons = waitingCard.opts?.buttons ?? [];
  assert.deepEqual(
    waitingButtons.map((button) => button.value),
    [
      { kind: 'goal_action', goalId: 'goal_wait_1', projectId: 'project_1', action: 'approve_gate' },
      { kind: 'goal_action', goalId: 'goal_wait_1', projectId: 'project_1', action: 'pause' },
      { kind: 'goal_action', goalId: 'goal_wait_1', projectId: 'project_1', action: 'abort' },
    ],
  );
  assert.deepEqual(
    waitingButtons.map((button) => button.label),
    ['批准继续', '暂停等待查看', '中止任务'],
  );
  assert.deepEqual(
    waitingButtons.map((button) => button.primary === true),
    [true, false, false],
  );

  const ready: GoalAttentionNotification = {
    goalId: 'goal_ready_1',
    projectId: 'project_2',
    title: '同步远端分支并生成交付报告',
    kind: 'ready_to_merge',
    summary: '自动验收全部通过，等待确认合入默认分支。',
  };
  const readyResult = await manager.notifyGoalAttention(ready);
  assert.deepEqual(readyResult, { sent: true });
  const readyCard = adapter.cards[adapter.cards.length - 1];
  assert.ok(readyCard, 'ready_to_merge notification should send a card');
  assert.ok(readyCard.markdown.includes('长程任务验收通过 · 待合入'));
  assert.ok(readyCard.markdown.includes(ready.title));
  assert.ok(readyCard.markdown.includes(ready.summary));
  const readyButtons = readyCard.opts?.buttons ?? [];
  assert.deepEqual(
    readyButtons.map((button) => button.value),
    [
      { kind: 'goal_action', goalId: 'goal_ready_1', projectId: 'project_2', action: 'merge' },
      { kind: 'goal_action', goalId: 'goal_ready_1', projectId: 'project_2', action: 'pause' },
    ],
  );
  assert.deepEqual(
    readyButtons.map((button) => button.label),
    ['确认合入默认分支', '暂缓查看'],
  );
  assert.deepEqual(
    readyButtons.map((button) => button.primary === true),
    [true, false],
  );
  await manager.stop();
});

test('notifyGoalAttention quietly skips when the project chat is not bound', async () => {
  const { manager, adapter } = await setup({ bindOwner: false });
  const before = adapter.cards.length;
  const result = await manager.notifyGoalAttention({
    goalId: 'goal_unbound',
    projectId: 'project_unbound',
    title: '未绑定会话的 Goal',
    kind: 'ready_to_merge',
    summary: '不应发送卡片。',
  });
  assert.equal(result.sent, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok((result.reason ?? '').length > 0);
  assert.equal(adapter.cards.length, before);
  await manager.stop();
});

test('handleCardAction rejects goal_action from non-whitelisted users without calling the handler', async () => {
  const { manager, adapter } = await setup();
  const calls: Array<{ goalId: string; projectId: string; action: GoalCardActionType; operatorOpenId?: string }> = [];
  manager.setGoalActionHandler(async (input) => {
    calls.push(input);
    return { ok: true, message: '不应执行' };
  });

  const result = await adapter.emitCardAction(
    goalActionEvent(
      { kind: 'goal_action', goalId: 'goal_1', projectId: 'project_1', action: 'approve_gate' },
      { openId: 'ou_stranger' },
    ),
  );
  assert.equal(calls.length, 0, 'handler must never run for non-whitelisted users');
  assert.equal(result?.toast?.type, 'warning');
  assert.ok(result?.toast?.content.includes('未授权'));
  await manager.stop();
});

test('handleCardAction dispatches whitelisted approve_gate, merge and pause to the goal handler', async () => {
  const { manager, adapter } = await setup();
  const calls: Array<{ goalId: string; projectId: string; action: GoalCardActionType; operatorOpenId?: string }> = [];
  let nextResult = { ok: true, message: 'ok' };
  const handler: GoalActionHandler = async (input) => {
    calls.push(input);
    return nextResult;
  };
  manager.setGoalActionHandler(handler);

  const actions = ['approve_gate', 'merge', 'pause'] as const;
  for (const [index, action] of actions.entries()) {
    nextResult = { ok: true, message: `已执行 ${action}` };
    const result = await adapter.emitCardAction(
      goalActionEvent({
        kind: 'goal_action',
        goalId: `goal_${index}`,
        projectId: `project_${index}`,
        action,
      }),
    );
    assert.equal(result?.toast?.type, 'success');
    assert.equal(result?.toast?.content, `已执行 ${action}`);
  }
  assert.deepEqual(calls, [
    { goalId: 'goal_0', projectId: 'project_0', action: 'approve_gate', operatorOpenId: OWNER_OPEN_ID },
    { goalId: 'goal_1', projectId: 'project_1', action: 'merge', operatorOpenId: OWNER_OPEN_ID },
    { goalId: 'goal_2', projectId: 'project_2', action: 'pause', operatorOpenId: OWNER_OPEN_ID },
  ]);

  nextResult = { ok: false, message: '当前状态不可合入' };
  const failed = await adapter.emitCardAction(
    goalActionEvent({
      kind: 'goal_action',
      goalId: 'goal_3',
      projectId: 'project_3',
      action: 'merge',
    }),
  );
  assert.equal(failed?.toast?.type, 'error');
  assert.equal(failed?.toast?.content, '当前状态不可合入');
  assert.equal(calls.length, 4);

  manager.setGoalActionHandler(null);
  const missing = await adapter.emitCardAction(
    goalActionEvent({
      kind: 'goal_action',
      goalId: 'goal_4',
      projectId: 'project_4',
      action: 'merge',
    }),
  );
  assert.equal(missing?.toast?.type, 'warning');
  assert.ok(missing?.toast?.content.includes('暂未接入'));
  assert.equal(calls.length, 4, 'missing handler must not fall through to any default branch');
  await manager.stop();
});

test('handleCardAction rejects unknown goal_action types and malformed payloads without calling the handler', async () => {
  const { manager, adapter } = await setup();
  const calls: Array<{ goalId: string; projectId: string; action: GoalCardActionType; operatorOpenId?: string }> = [];
  manager.setGoalActionHandler(async (input) => {
    calls.push(input);
    return { ok: true, message: '不应执行' };
  });

  const invalidValues: Array<Record<string, unknown>> = [
    { kind: 'goal_action', goalId: 'goal_1', projectId: 'project_1', action: 'force_merge' },
    { kind: 'goal_action', goalId: 'goal_1', projectId: 'project_1', action: 'APPROVE_GATE' },
    { kind: 'goal_action', goalId: 'goal_1', projectId: 'project_1', action: '' },
    { kind: 'goal_action', goalId: '', projectId: 'project_1', action: 'merge' },
    { kind: 'goal_action', goalId: 'goal_1', projectId: '', action: 'merge' },
  ];
  for (const value of invalidValues) {
    const result = await adapter.emitCardAction(goalActionEvent(value));
    assert.equal(result?.toast?.type, 'warning', `invalid payload should return warning: ${JSON.stringify(value)}`);
    assert.ok(result?.toast?.content.includes('无效的长程任务操作参数'));
  }
  assert.equal(calls.length, 0, 'handler must never run for invalid goal action payloads');
  await manager.stop();
});
