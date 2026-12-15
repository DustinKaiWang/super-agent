import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  FeishuChannelConfigSchema,
  GLOBAL_PROJECT_ID,
  type FileAttachment,
  type OperatorWarning,
  type Session,
  type WsServerMessage,
} from '@super-agent/protocol';
import {
  ChannelManager,
  extractOutboundFileMarkers,
  FEISHU_CONFIG_KEY,
} from '../src/channels/channel-manager.ts';
import type {
  ChannelMessageHandler,
  ChannelRuntimeState,
  ChannelSendResult,
  ChannelCardActionHandler,
  ChannelStateChangeHandler,
  IMCardActionEvent,
  IMCardActionResult,
  IMChannelAdapter,
  IncomingChannelMessage,
  MarkdownCardOptions,
} from '../src/channels/types.ts';
import { SuperAgentDb } from '../src/db.ts';
import type { Orchestrator, ProjectMetadataWithCommander } from '../src/orchestrator.ts';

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
  readonly updates: Array<{
    messageId: string;
    title: string;
    markdown: string;
    opts?: MarkdownCardOptions;
  }> = [];
  readonly texts: Array<{ chatId: string; text: string }> = [];
  readonly sentFiles: Array<{ chatId: string; filePath: string; fileName?: string }> = [];
  readonly failSendFileFor = new Set<string>();
  startCalls = 0;
  stopCalls = 0;
  private seq = 0;

  async start(): Promise<void> {
    this.startCalls++;
    this.setState('connected');
  }

  async stop(): Promise<void> {
    this.stopCalls++;
    this.setState('disconnected');
  }

  private setState(state: ChannelRuntimeState['state']): void {
    this.state = {
      state,
      lastError: null,
      connectedAt: state === 'connected' ? new Date().toISOString() : null,
    };
    for (const h of [...this.stateHandlers]) h({ ...this.state });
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

  async updateMarkdownCard(
    messageId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult> {
    this.updates.push({ messageId, title, markdown, opts });
    return { messageId };
  }

  async sendText(chatId: string, text: string): Promise<ChannelSendResult> {
    this.texts.push({ chatId, text });
    return { messageId: `om_text_${++this.seq}` };
  }

  async sendFile(
    chatId: string,
    filePath: string,
    fileName?: string,
  ): Promise<ChannelSendResult> {
    this.sentFiles.push({ chatId, filePath, fileName });
    if (this.failSendFileFor.has(path.basename(filePath))) {
      throw new Error('文件超过飞书 30 MB 发送上限，请直接在桌面端查看');
    }
    return { messageId: `om_file_${++this.seq}` };
  }

  async receive(
    partial: Partial<IncomingChannelMessage> & { text: string },
  ): Promise<void> {
    const message: IncomingChannelMessage = {
      channel: 'feishu',
      messageId: `om_in_${++this.seq}`,
      chatId: 'chat_p2p',
      chatType: 'p2p',
      senderId: 'ou_owner',
      receivedAt: new Date().toISOString(),
      ...partial,
    };
    for (const handler of [...this.messageHandlers]) {
      await handler(message);
    }
  }
}

type TurnListener = (info: {
  session: Session;
  text: string;
  isError: boolean;
  replyChannel?: { channel: string; chatId?: string; messageId?: string };
}) => void;
type WarningListener = (info: { session: Session; warning: OperatorWarning }) => void;
type DeltaListener = (info: {
  sessionId: string;
  projectId: string;
  role: Session['role'];
  text: string;
  replyChannel?: { channel: string; chatId?: string; messageId?: string };
}) => void;

class FakeOrchestrator {
  readonly sendCalls: Array<{
    sessionId: string;
    text: string;
    attachments?: unknown;
    options?: {
      mode?: 'queue' | 'interrupt';
      source?: string;
      replyChannel?: { channel: string; chatId?: string; messageId?: string };
      files?: unknown;
    };
  }> = [];
  readonly cancelled: string[] = [];
  metadata: ProjectMetadataWithCommander[] = [];
  private readonly turnListeners = new Set<TurnListener>();
  private readonly warningListeners = new Set<WarningListener>();
  private readonly deltaListeners = new Set<DeltaListener>();

  async sendUserMessage(
    sessionId: string,
    text: string,
    attachments?: unknown,
    options?: {
      mode?: 'queue' | 'interrupt';
      source?: string;
      replyChannel?: { channel: string; chatId?: string; messageId?: string };
      files?: unknown;
    },
  ) {
    this.sendCalls.push({ sessionId, text, attachments, options });
    return { queued: false };
  }

  cancelSession(sessionId: string): Session | null {
    this.cancelled.push(sessionId);
    return { id: sessionId } as Session;
  }

  listProjectsMetadata(): ProjectMetadataWithCommander[] {
    return this.metadata;
  }

  onTurnFinished(listener: TurnListener): () => void {
    this.turnListeners.add(listener);
    return () => {
      this.turnListeners.delete(listener);
    };
  }

  onOperatorWarning(listener: WarningListener): () => void {
    this.warningListeners.add(listener);
    return () => {
      this.warningListeners.delete(listener);
    };
  }

  onTurnDelta(listener: DeltaListener): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  emitTurnFinished(info: {
    session: Session;
    text: string;
    isError: boolean;
    replyChannel?: { channel: string; chatId?: string; messageId?: string };
  }): void {
    for (const listener of [...this.turnListeners]) listener(info);
  }

  emitOperatorWarning(info: { session: Session; warning: OperatorWarning }): void {
    for (const listener of [...this.warningListeners]) listener(info);
  }

  emitTurnDelta(info: {
    sessionId: string;
    projectId: string;
    role: Session['role'];
    text: string;
    replyChannel?: { channel: string; chatId?: string; messageId?: string };
  }): void {
    for (const listener of [...this.deltaListeners]) listener(info);
  }
}

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(overrides: {
  notifyPatrolWarnings?: boolean;
  streamThrottleMs?: number;
} = {}) {
  const db = new SuperAgentDb(':memory:');
  const globalProject = db.ensureGlobalProject(makeDir('sa-channel-global-'));
  const orchestrator = new FakeOrchestrator();
  const broadcasts: WsServerMessage[] = [];
  const uploadsDir = makeDir('sa-channel-uploads-');
  let adapter: FakeAdapter | null = null;
  const manager = new ChannelManager({
    db,
    orchestrator: orchestrator as unknown as Orchestrator,
    uploadsDir,
    broadcast: (msg) => {
      broadcasts.push(msg);
    },
    createFeishuAdapter: () => {
      adapter = new FakeAdapter();
      return adapter;
    },
    streamThrottleMs: overrides.streamThrottleMs ?? 1,
  });
  await manager.updateFeishuConfig({
    enabled: true,
    appId: 'cli_test',
    appSecret: 'sec_secret_123',
    notifyPatrolWarnings: overrides.notifyPatrolWarnings ?? true,
  });
  assert.ok(adapter, 'fake adapter must be created once enabled');
  return {
    db,
    globalProject,
    orchestrator,
    manager,
    broadcasts,
    uploadsDir,
    adapter: adapter as FakeAdapter,
  };
}

async function bindOwner(adapter: FakeAdapter, manager: ChannelManager): Promise<void> {
  const code = manager.getFeishuStatus().pairingCode;
  assert.ok(code, 'a pairing code must be generated');
  await adapter.receive({ text: `/bind ${code}` });
  await flushAsync();
}

function storedConfig(db: SuperAgentDb) {
  return FeishuChannelConfigSchema.parse(JSON.parse(db.getSetting(FEISHU_CONFIG_KEY)));
}

function makeProjectMetadata(
  project: { id: string; name: string },
  aliases: string[] = [],
): ProjectMetadataWithCommander {
  return {
    id: project.id,
    name: project.name,
    repoPath: '',
    defaultBranch: 'main',
    summary: null,
    aliases,
    activeOperators: 0,
    commanderStatus: 'idle',
    memorySummary: '',
  };
}

function makeWarning(session: Session, detail: string): OperatorWarning {
  return {
    sessionId: session.id,
    projectId: session.projectId,
    kind: 'doom_loop',
    detail,
    action: 'WARN_COMMANDER',
    elapsedMs: 1000,
    toolCalls: 4,
    failedToolCalls: 2,
    updatedAt: new Date().toISOString(),
  };
}

test('unbound user is rejected by the hard whitelist and never reaches the orchestrator', async () => {
  const { orchestrator, adapter } = await setup();
  await adapter.receive({ text: '你好，帮我做点事', senderId: 'ou_stranger' });
  await flushAsync();

  assert.equal(orchestrator.sendCalls.length, 0);
  assert.equal(adapter.cards.length, 0);
  assert.ok(adapter.texts.some((t) => t.text.includes('未授权')));
  assert.ok(adapter.texts.some((t) => t.text.includes('/bind')));
});

test('/bind binds an owner with a valid pairing code, rejects wrong codes, and persists whitelist', async () => {
  const { db, manager, adapter } = await setup();
  const code = manager.getFeishuStatus().pairingCode!;
  const wrongCode = code === '000000' ? '111111' : '000000';

  await adapter.receive({ text: `/bind ${wrongCode}` });
  await flushAsync();
  assert.equal(storedConfig(db).allowedOpenIds.length, 0);
  assert.ok(adapter.texts.some((t) => t.text.includes('配对码无效')));

  await adapter.receive({ text: `/bind ${code}`, senderId: 'ou_owner', chatId: 'chat_p2p' });
  await flushAsync();

  const cfg = storedConfig(db);
  assert.deepEqual(cfg.allowedOpenIds, ['ou_owner']);
  assert.equal(cfg.primaryChatId, 'chat_p2p');
  assert.equal(manager.getFeishuStatus().pairingCode, null);
  assert.equal(manager.getFeishuStatus().primaryChatId, 'chat_p2p');
  assert.ok(adapter.cards.some((c) => c.title.includes('绑定成功')));
});

test('whitelisted slash commands: /help, /status, /stop, /p', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);

  // /help
  const cardsBeforeHelp = adapter.cards.length;
  await adapter.receive({ text: '/help' });
  await flushAsync();
  const helpCard = adapter.cards[cardsBeforeHelp];
  assert.ok(helpCard);
  assert.ok(helpCard.markdown.includes('/status'));
  assert.ok(helpCard.markdown.includes('/stop'));
  assert.ok(helpCard.markdown.includes('/p'));

  // Seed a project + active operator for /status and /p.
  const repo = makeDir('sa-channel-project-');
  const project = db.createProject({ name: '演示项目', repoPath: repo });
  const commander = db.ensureCommanderSession(project);
  orchestrator.metadata = [makeProjectMetadata(project, ['demo'])];
  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: '修复登录',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'm',
    branch: 'sa/op-1',
    baseBranch: 'main',
    worktreePath: repo,
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  orchestrator.emitOperatorWarning({
    session: operator,
    warning: makeWarning(operator, '重复调用工具'),
  });
  await flushAsync();

  // /status contains project name, active operator, and patrol warning.
  const cardsBeforeStatus = adapter.cards.length;
  await adapter.receive({ text: '/status' });
  await flushAsync();
  const statusCard = adapter.cards[cardsBeforeStatus];
  assert.ok(statusCard);
  assert.ok(statusCard.markdown.includes('演示项目'));
  assert.ok(statusCard.markdown.includes(operator.id));
  assert.ok(statusCard.markdown.includes('重复调用工具'));

  // /stop valid operator
  await adapter.receive({ text: `/stop ${operator.id}` });
  await flushAsync();
  assert.deepEqual(orchestrator.cancelled, [operator.id]);
  assert.ok(adapter.texts.some((t) => t.text.includes('已停止')));

  // /stop unknown or non-operator
  await adapter.receive({ text: `/stop ${commander.id}` });
  await flushAsync();
  assert.equal(orchestrator.cancelled.length, 1);
  assert.ok(adapter.texts.some((t) => t.text.includes('未找到 Operator')));

  // /p matches alias case-insensitively and routes to the project Commander.
  await adapter.receive({ text: '/p DEMO 请修复登录超时' });
  await flushAsync();
  assert.equal(orchestrator.sendCalls.length, 1);
  assert.equal(orchestrator.sendCalls[0].sessionId, commander.id);
  assert.equal(orchestrator.sendCalls[0].text, '请修复登录超时');
  assert.equal(orchestrator.sendCalls[0].options.mode, 'queue');
  assert.equal(orchestrator.sendCalls[0].options.source, 'user');
  assert.equal(orchestrator.sendCalls[0].options.replyChannel?.channel, 'feishu');
  assert.equal(orchestrator.sendCalls[0].options.replyChannel?.chatId, 'chat_p2p');
  assert.ok(adapter.cards.some((c) => c.title === '演示项目 · 处理中'));

  // /p unknown project lists available project names and does not dispatch.
  await adapter.receive({ text: '/p 不存在的项目 你好' });
  await flushAsync();
  assert.equal(orchestrator.sendCalls.length, 1);
  assert.ok(adapter.texts.some((t) => t.text.includes('未匹配到项目') && t.text.includes('演示项目')));
});

test('normal message with image attachment routes to Pelican, sends one ack card, and updates it in place', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const cardsBefore = adapter.cards.length;

  const attachment = {
    id: 'img_1',
    name: 'screen.png',
    mimeType: 'image/png',
    url: '/api/uploads/screen.png',
  };
  await adapter.receive({
    text: '看看这张截图',
    senderId: 'ou_owner',
    chatId: 'chat_p2p',
    attachments: [attachment],
  });
  await flushAsync();

  assert.equal(orchestrator.sendCalls.length, 1);
  assert.equal(orchestrator.sendCalls[0].sessionId, pelican.id);
  assert.equal(orchestrator.sendCalls[0].text, '看看这张截图');
  assert.deepEqual(orchestrator.sendCalls[0].attachments, [attachment]);
  assert.equal(orchestrator.sendCalls[0].options.mode, 'queue');
  assert.equal(orchestrator.sendCalls[0].options.source, 'user');
  assert.equal(orchestrator.sendCalls[0].options.replyChannel.channel, 'feishu');
  assert.equal(orchestrator.sendCalls[0].options.replyChannel.chatId, 'chat_p2p');
  assert.ok(orchestrator.sendCalls[0].options.replyChannel.messageId);
  assert.equal(adapter.cards.length, cardsBefore + 1);
  const ack = adapter.cards[cardsBefore];
  assert.equal(ack.title, '鹈鹕助理 · 处理中');
  assert.ok(ack.markdown.includes('已收到'));

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '截图里是登录报错，我来处理。',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();

  const update = adapter.updates.find((u) => u.messageId === ack.messageId);
  assert.ok(update, 'ack card must be updated in place');
  assert.equal(update.markdown, '截图里是登录报错，我来处理。');
  assert.equal(update.opts?.chatId, 'chat_p2p');
  // No extra proactive card because the pending placeholder was consumed.
  assert.equal(adapter.cards.length, cardsBefore + 1);
});

test('Pelican async wake without a Feishu origin never pushes to Feishu (local stays local)', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  assert.equal(pelican.projectId, GLOBAL_PROJECT_ID);
  const cardsBefore = adapter.cards.length;

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '项目进展：登录问题已定位并修复。',
    isError: false,
  });
  await flushAsync();

  assert.equal(adapter.cards.length, cardsBefore, 'no proactive card may be pushed');
  assert.equal(adapter.updates.length, 0);
  assert.equal(adapter.texts.length, 0);
  await manager.stop();
});

test('Pelican async wake with a Feishu-originated callback pushes the progress card back to that chat', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const cardsBefore = adapter.cards.length;

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '项目进展：登录问题已定位并修复。',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();

  assert.equal(adapter.updates.length, 0);
  const pushed = adapter.cards[cardsBefore];
  assert.ok(pushed);
  assert.equal(pushed.chatId, 'chat_p2p');
  assert.equal(pushed.title, '鹈鹕助理 · 项目进展汇报');
  assert.ok(pushed.markdown.includes('登录问题已定位并修复'));
  await manager.stop();
});

test('local (desktop) turn never consumes a pending Feishu ack card nor sends to Feishu', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);

  // A Feishu ask queues an ack card on the Pelican session.
  await adapter.receive({ text: '来自飞书的问题' });
  await flushAsync();
  const ack = adapter.cards.at(-1)!;
  assert.ok(ack);
  const cardsAfterAck = adapter.cards.length;

  // A local turn finishes while the Feishu ack card is still pending.
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '这是桌面端的回复。',
    isError: false,
    replyChannel: { channel: 'local' },
  });
  await flushAsync();

  assert.equal(adapter.updates.length, 0, 'local turn must not touch the Feishu card');
  assert.equal(adapter.cards.length, cardsAfterAck, 'local turn must not send any card');

  // The queued Feishu turn finishing afterwards still updates its own card.
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '这是飞书问题的回复。',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();
  const update = adapter.updates.find((u) => u.messageId === ack.messageId);
  assert.ok(update, 'feishu turn must update its own ack card');
  assert.equal(update.markdown, '这是飞书问题的回复。');
  await manager.stop();
});

test('interleaved Feishu asks from two chats each update their own card', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);

  await adapter.receive({ text: '聊天 A 的问题', chatId: 'chat_A' });
  await flushAsync();
  await adapter.receive({ text: '聊天 B 的问题', chatId: 'chat_B' });
  await flushAsync();
  const ackA = adapter.cards.at(-2)!;
  const ackB = adapter.cards.at(-1)!;
  assert.equal(ackA.chatId, 'chat_A');
  assert.equal(ackB.chatId, 'chat_B');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '给 B 的回复',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_B' },
  });
  await flushAsync();
  let update = adapter.updates.find((u) => u.messageId === ackB.messageId);
  assert.ok(update, 'chat B turn must update chat B card');
  assert.equal(update.markdown, '给 B 的回复');
  assert.ok(!adapter.updates.some((u) => u.messageId === ackA.messageId), 'no cross-chat update');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '给 A 的回复',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_A' },
  });
  await flushAsync();
  update = adapter.updates.find((u) => u.messageId === ackA.messageId);
  assert.ok(update, 'chat A turn must update chat A card');
  assert.equal(update.markdown, '给 A 的回复');
  await manager.stop();
});

test('Operator patrol warnings push an alert card only when enabled, and respect connected state', async () => {
  const enabled = await setup({ notifyPatrolWarnings: true });
  await bindOwner(enabled.adapter, enabled.manager);
  const project = enabled.db.createProject({ name: 'P', repoPath: makeDir('sa-ch-p-') });
  const op = enabled.db.createSession({
    projectId: project.id,
    role: 'operator',
    title: '长任务',
    nodeId: 'n',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const cardsBefore = enabled.adapter.cards.length;
  enabled.orchestrator.emitOperatorWarning({
    session: op,
    warning: makeWarning(op, '死循环风险'),
  });
  await flushAsync();
  const alert = enabled.adapter.cards[cardsBefore];
  assert.ok(alert, 'warning card must be pushed when enabled');
  assert.equal(alert.chatId, 'chat_p2p');
  assert.ok(alert.markdown.includes(op.id));
  assert.ok(alert.markdown.includes('死循环风险'));
  assert.ok(alert.markdown.includes(`/stop ${op.id}`));

  const disabled = await setup({ notifyPatrolWarnings: false });
  await bindOwner(disabled.adapter, disabled.manager);
  const project2 = disabled.db.createProject({ name: 'P2', repoPath: makeDir('sa-ch-p2-') });
  const op2 = disabled.db.createSession({
    projectId: project2.id,
    role: 'operator',
    title: '长任务2',
    nodeId: 'n',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const cardsBefore2 = disabled.adapter.cards.length;
  disabled.orchestrator.emitOperatorWarning({
    session: op2,
    warning: makeWarning(op2, '死循环风险'),
  });
  await flushAsync();
  assert.equal(disabled.adapter.cards.length, cardsBefore2, 'no warning push when disabled');
});

test('getFeishuStatus never leaks appSecret and empty secret updates keep the stored secret', async () => {
  const { db, manager } = await setup();
  const status = manager.getFeishuStatus();
  assert.equal(status.hasAppSecret, true);
  assert.ok(!JSON.stringify(status).includes('sec_secret_123'));

  await manager.updateFeishuConfig({ appId: 'cli_updated', appSecret: '' });
  const next = manager.getFeishuStatus();
  assert.equal(next.appId, 'cli_updated');
  assert.equal(next.hasAppSecret, true);
  assert.ok(!JSON.stringify(next).includes('sec_secret_123'));
  assert.equal(storedConfig(db).appSecret, 'sec_secret_123');
});

test('onTurnDelta merges short deltas, throttles in-flight cards, and finalizes once', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '开始任务' });
  await flushAsync();
  const ack = adapter.cards.at(-1)!;
  assert.ok(ack.messageId);

  const deltaChannel = { channel: 'feishu', chatId: 'chat_p2p' };
  orchestrator.emitTurnDelta({ sessionId: pelican.id, projectId: pelican.projectId, role: 'commander', text: '1'.repeat(35), replyChannel: deltaChannel });
  orchestrator.emitTurnDelta({ sessionId: pelican.id, projectId: pelican.projectId, role: 'commander', text: '1'.repeat(70), replyChannel: deltaChannel });
  await new Promise((resolve) => setTimeout(resolve, 4));

  let updates = adapter.updates.filter((u) => u.messageId === ack.messageId && u.title === '鹈鹕助理 · 生成中');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].markdown, `1`.repeat(70) + ' ▍');

  let streamLength = 70;
  for (let i = 0; i < 12; i += 1) {
    streamLength += 35;
    orchestrator.emitTurnDelta({
      sessionId: pelican.id,
      projectId: pelican.projectId,
      role: 'commander',
      text: '1'.repeat(streamLength),
      replyChannel: deltaChannel,
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  updates = adapter.updates.filter((u) => u.messageId === ack.messageId && u.title === '鹈鹕助理 · 生成中');
  assert.equal(updates.length, 12);

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '1'.repeat(streamLength + 35),
    replyChannel: deltaChannel,
  });
  await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(
    adapter.updates.filter((u) => u.messageId === ack.messageId && u.title === '鹈鹕助理 · 生成中').length,
    12,
  );

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '最终完整回复',
    isError: false,
    replyChannel: deltaChannel,
  });
  await flushAsync();
  await new Promise((resolve) => setTimeout(resolve, 4));
  const finalUpdate = adapter.updates.find((u) => u.messageId === ack.messageId && u.markdown === '最终完整回复');
  assert.ok(finalUpdate);
  assert.equal(adapter.updates.filter((u) => u.messageId === ack.messageId && u.title === '鹈鹕助理 · 生成中').length, 12);
  await manager.stop();
});

test('final decision reply attaches A/B/C callback buttons with session context', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '请选择' });
  await flushAsync();
  const ack = adapter.cards.at(-1)!;
  const markdown = ['### 待决策', '- A. 方案一', '- B. 方案二', '- C. 方案三'].join('\n');
  orchestrator.emitTurnFinished({
    session: pelican,
    text: markdown,
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();
  const update = adapter.updates.find((u) => u.messageId === ack.messageId);
  assert.ok(update);
  assert.deepEqual(update.opts?.buttons?.map((b) => b.key), ['A', 'B', 'C']);
  assert.equal(update.opts?.buttons?.[0].value.kind, 'decision');
  assert.equal(update.opts?.buttons?.[0].value.choice, 'A');
  assert.equal(update.opts?.buttons?.[0].value.replyText, 'a');
  assert.equal(update.opts?.buttons?.[0].value.sessionId, pelican.id);
  assert.equal(update.opts?.buttons?.[0].value.projectId, GLOBAL_PROJECT_ID);
  await manager.stop();
});

test('authorized decision click dispatches once and deduplicates the same card', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const ack = await adapter.sendMarkdownCard('chat_p2p', '测试决策', '### 待决策\n- A. 选择');
  const event: IMCardActionEvent = {
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: ack.messageId,
    value: { kind: 'decision', choice: 'A', replyText: 'a', sessionId: pelican.id, projectId: GLOBAL_PROJECT_ID },
  };
  const first = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(first?.toast?.type, 'success');
  assert.equal(orchestrator.sendCalls.at(-1)?.sessionId, pelican.id);
  assert.equal(orchestrator.sendCalls.at(-1)?.text, 'a');
  const second = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(second?.toast?.content, '该决策已提交，无需重复点击');
  assert.equal(orchestrator.sendCalls.filter((call) => call.text === 'a').length, 1);
  await manager.stop();
});

test('unauthorized decision click is blocked by the strict whitelist', async () => {
  const { manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const ack = await adapter.sendMarkdownCard('chat_p2p', '测试决策', '### 待决策\n- A. 选择');
  const result = await adapter.emitCardAction({
    channel: 'feishu',
    openId: 'ou_stranger',
    chatId: 'chat_p2p',
    messageId: ack.messageId,
    value: { kind: 'decision', choice: 'A', replyText: 'a', sessionId: 's', projectId: 'p' },
  });
  await flushAsync();
  assert.equal(result?.toast?.type, 'warning');
  assert.equal(orchestrator.sendCalls.length, 0);
  await manager.stop();
});

test('pure file messages pass files through to orchestrator.sendUserMessage', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const file: FileAttachment = {
    id: 'file_1',
    name: 'report.pdf',
    mimeType: 'application/pdf',
    size: 1024,
    path: '/tmp/example/report.pdf',
    storedName: 'stored_report.pdf',
    projectScope: 'feishu',
  };

  await adapter.receive({ text: '', files: [file] });
  await flushAsync();

  assert.equal(orchestrator.sendCalls.length, 1);
  const call = orchestrator.sendCalls[0];
  assert.equal(call.sessionId, pelican.id);
  assert.deepEqual((call.options as { files?: FileAttachment[] }).files, [file]);
  assert.ok(call.text.length > 0, 'pure file message should still produce a prompt');
  await manager.stop();
});

test('extractOutboundFileMarkers strips markers and keeps up to 5 unique paths', () => {
  const markdown = [
    '结果如下：',
    '[[send-file:/tmp/a.pdf]]',
    '[[send-file:/tmp/a.pdf]]',
    '[[send-file:/tmp/b.pdf]]',
    '[[send-file:/tmp/c.pdf]]',
    '[[send-file:/tmp/d.pdf]]',
    '[[send-file:/tmp/e.pdf]]',
    '[[send-file:/tmp/f.pdf]]',
  ].join('\n');

  const { cleanedMarkdown, filePaths } = extractOutboundFileMarkers(markdown);
  assert.deepEqual(filePaths, [
    '/tmp/a.pdf',
    '/tmp/b.pdf',
    '/tmp/c.pdf',
    '/tmp/d.pdf',
    '/tmp/e.pdf',
  ]);
  assert.ok(!cleanedMarkdown.includes('[[send-file:'));
  assert.ok(cleanedMarkdown.includes('结果如下：'));
});

test('outbound file markers enforce allowed roots and keep sending after a failure', async () => {
  const { db, manager, orchestrator, adapter, uploadsDir } = await setup();
  await bindOwner(adapter, manager);
  const repo = makeDir('sa-channel-repo-');
  const project = db.createProject({ name: '文件项目', repoPath: repo });
  const commander = db.ensureCommanderSession(project);
  orchestrator.metadata = [makeProjectMetadata(project)];

  const repoFile = path.join(repo, 'report.pdf');
  const uploadFile = path.join(uploadsDir, 'analysis.txt');
  const failingFile = path.join(uploadsDir, 'too-large.pdf');
  const missingFile = path.join(repo, 'missing.pdf');
  await fs.promises.writeFile(repoFile, 'pdf');
  await fs.promises.writeFile(uploadFile, 'txt');
  await fs.promises.writeFile(failingFile, 'big');
  adapter.failSendFileFor.add(path.basename(failingFile));

  await adapter.receive({ text: '/p 文件项目 分析文件' });
  await flushAsync();
  const ack = adapter.cards.at(-1)!;
  assert.ok(ack);

  const reply = [
    '分析完成，结果见附件。',
    `[[send-file:${repoFile}]]`,
    `[[send-file:${failingFile}]]`,
    `[[send-file:${uploadFile}]]`,
    `[[send-file:${repoFile}]]`,
    '[[send-file:/etc/passwd]]',
    `[[send-file:${missingFile}]]`,
  ].join('\n');
  orchestrator.emitTurnFinished({
    session: commander,
    text: reply,
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });

  await waitFor(() => adapter.sentFiles.length >= 3 && adapter.texts.length > 0);
  await flushAsync();

  const update = adapter.updates.find(
    (u) => u.messageId === ack.messageId && u.markdown.includes('分析完成'),
  );
  assert.ok(update, 'final card should be updated with cleaned markdown');
  assert.ok(!update.markdown.includes('[[send-file:'));

  assert.deepEqual(
    adapter.sentFiles.map((f) => ({ chatId: f.chatId, name: path.basename(f.filePath) })),
    [
      { chatId: 'chat_p2p', name: 'report.pdf' },
      { chatId: 'chat_p2p', name: 'too-large.pdf' },
      { chatId: 'chat_p2p', name: 'analysis.txt' },
    ],
  );
  assert.ok(adapter.sentFiles.every((f) => !f.filePath.includes('/etc/passwd')));
  assert.ok(adapter.texts.some((t) => t.text.includes('文件发送失败（too-large.pdf）')));

  await manager.stop();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});
