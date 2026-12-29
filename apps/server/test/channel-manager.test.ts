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
  type QueuedMessageItem,
  type Session,
  type WsServerMessage,
} from '@super-agent/protocol';
import {
  ChannelManager,
  collectDecryptedFeishuSecrets,
  detectSensitiveSendFile,
  encryptStoredFeishuConfig,
  extractOutboundFileMarkers,
  extractSendFiles,
  FEISHU_CONFIG_KEY,
  formatCommanderFootnote,
  normalizeOutboundFilePath,
  resolveAllowedSendFilePath,
  type FeishuAdapterFactoryOptions,
} from '../src/channels/channel-manager.ts';
import { getCredentialVault, setCredentialVault } from '../src/credentials/credential-store.ts';
import { createSecretVault } from '../src/security/secret-vault.ts';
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
  ReplyStreamFinishOptions,
  ReplyStreamHandle,
  ReplyStreamOptions,
} from '../src/channels/types.ts';
import { SuperAgentDb } from '../src/db.ts';
import type {
  Orchestrator,
  OrchestratorDailyBudgetExceededInfo,
  OrchestratorQueuedMessageStartedInfo,
  ProjectMetadataWithCommander,
} from '../src/orchestrator.ts';
import { UsageLedger } from '../src/usage/usage-ledger.ts';

interface FakeStreamRecord {
  opts: ReplyStreamOptions;
  started: boolean;
  initialText?: string;
  deltas: string[];
  progresses: string[];
  finished?: { finalText?: string; opts?: ReplyStreamFinishOptions };
  aborted?: string;
  messageId: string | null;
}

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
  readonly reactions: Array<{ messageId: string; emojiType: string }> = [];
  readonly removedReactions: Array<{ messageId: string; reactionId: string }> = [];
  readonly streams: FakeStreamRecord[] = [];
  cardSendError: Error | null = null;
  startCalls = 0;
  stopCalls = 0;
  private seq = 0;
  private reactionSeq = 0;
  private streamSeq = 0;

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

  async addReaction(messageId: string, emojiType = 'Typing'): Promise<string | null> {
    this.reactions.push({ messageId, emojiType });
    return `reaction_${++this.reactionSeq}`;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    this.removedReactions.push({ messageId, reactionId });
  }

  createReplyStream(opts: ReplyStreamOptions): ReplyStreamHandle {
    const record: FakeStreamRecord = {
      opts,
      started: false,
      deltas: [],
      progresses: [],
      messageId: null,
    };
    this.streams.push(record);
    return {
      start: async (initialText?: string) => {
        record.started = true;
        record.initialText = initialText;
        record.messageId = `om_stream_${++this.streamSeq}`;
        return record.messageId;
      },
      pushDelta: (fullText: string) => {
        record.deltas.push(fullText);
      },
      pushProgress: (progress: string) => {
        record.progresses.push(progress);
      },
      finish: async (finalText?: string, finishOpts?: ReplyStreamFinishOptions) => {
        record.finished = { finalText, opts: finishOpts };
      },
      abort: async (errorText: string) => {
        record.aborted = errorText;
      },
      getMessageId: () => record.messageId,
    };
  }

  async sendMarkdownCard(
    chatId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult> {
    if (this.cardSendError) throw this.cardSendError;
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
  [key: string]: unknown;
}) => void;
type WarningListener = (info: { session: Session; warning: OperatorWarning }) => void;
type DeltaListener = (info: {
  sessionId: string;
  projectId: string;
  role: Session['role'];
  text: string;
  replyChannel?: { channel: string; chatId?: string; messageId?: string };
  [key: string]: unknown;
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
  /** When true, sendUserMessage enqueues into `queueBySession` and returns queued:true. */
  forceQueued = false;
  readonly queueBySession = new Map<string, QueuedMessageItem[]>();
  readonly removedQueueItems: Array<{ sessionId: string; itemId: string }> = [];
  readonly steeredQueueItems: Array<{ sessionId: string; itemId: string }> = [];
  private queueSeq = 0;
  private readonly queuedStartedListeners = new Set<
    (info: OrchestratorQueuedMessageStartedInfo) => void | Promise<void>
  >();
  metadata: ProjectMetadataWithCommander[] = [];
  usageLedger: UsageLedger | null = null;
  private readonly turnListeners = new Set<TurnListener>();
  private readonly warningListeners = new Set<WarningListener>();
  private readonly deltaListeners = new Set<DeltaListener>();
  private readonly dailyBudgetListeners = new Set<
    (info: OrchestratorDailyBudgetExceededInfo) => void
  >();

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
    if (this.forceQueued) {
      const item: QueuedMessageItem = {
        id: `q_fake_${++this.queueSeq}`,
        sessionId,
        text,
        createdAt: new Date().toISOString(),
        ...(options?.replyChannel
          ? { replyChannel: options.replyChannel as QueuedMessageItem['replyChannel'] }
          : {}),
      };
      const list = this.queueBySession.get(sessionId) ?? [];
      list.push(item);
      this.queueBySession.set(sessionId, list);
      return {
        queued: true,
        item,
        queue: [...list],
        queueItemId: item.id,
        position: list.length,
      };
    }
    return { queued: false };
  }

  getSessionQueue(sessionId: string): QueuedMessageItem[] {
    return [...(this.queueBySession.get(sessionId) ?? [])];
  }

  removeQueuedMessage(sessionId: string, itemId: string): QueuedMessageItem[] {
    this.removedQueueItems.push({ sessionId, itemId });
    const list = this.queueBySession.get(sessionId);
    if (list) {
      const idx = list.findIndex((q) => q.id === itemId);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this.queueBySession.delete(sessionId);
    }
    return this.getSessionQueue(sessionId);
  }

  async steerQueuedMessage(
    sessionId: string,
    itemId: string,
  ): Promise<{ ok: boolean; session?: Session; queue: QueuedMessageItem[] }> {
    this.steeredQueueItems.push({ sessionId, itemId });
    const list = this.queueBySession.get(sessionId);
    const idx = list ? list.findIndex((q) => q.id === itemId) : -1;
    if (!list || idx < 0) {
      return { ok: false, queue: this.getSessionQueue(sessionId) };
    }
    const [item] = list.splice(idx, 1);
    if (list.length === 0) this.queueBySession.delete(sessionId);
    await this.emitQueuedMessageStarted({
      sessionId,
      item,
      queueItemId: item.id,
      reason: 'interrupt',
    });
    return {
      ok: true,
      session: { id: sessionId } as Session,
      queue: this.getSessionQueue(sessionId),
    };
  }

  onQueuedMessageStarted(
    listener: (info: OrchestratorQueuedMessageStartedInfo) => void | Promise<void>,
  ): () => void {
    this.queuedStartedListeners.add(listener);
    return () => {
      this.queuedStartedListeners.delete(listener);
    };
  }

  async emitQueuedMessageStarted(
    info: OrchestratorQueuedMessageStartedInfo,
  ): Promise<void> {
    for (const listener of [...this.queuedStartedListeners]) {
      await listener(info);
    }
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
    [key: string]: unknown;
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
    [key: string]: unknown;
  }): void {
    for (const listener of [...this.deltaListeners]) listener(info);
  }

  getUsageLedger(): UsageLedger {
    if (!this.usageLedger) throw new Error('usageLedger not configured on FakeOrchestrator');
    return this.usageLedger;
  }

  onDailyBudgetExceeded(
    listener: (info: OrchestratorDailyBudgetExceededInfo) => void,
  ): () => void {
    this.dailyBudgetListeners.add(listener);
    return () => {
      this.dailyBudgetListeners.delete(listener);
    };
  }

  getDailyBudgetListenerCount(): number {
    return this.dailyBudgetListeners.size;
  }

  emitDailyBudgetExceeded(info: OrchestratorDailyBudgetExceededInfo): void {
    for (const listener of [...this.dailyBudgetListeners]) listener(info);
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
  thinkingCardDelayMs?: number;
  homedir?: string;
} = {}) {
  const db = new SuperAgentDb(':memory:');
  const globalProject = db.ensureGlobalProject(makeDir('sa-channel-global-'));
  const orchestrator = new FakeOrchestrator();
  const ledger = new UsageLedger(db);
  orchestrator.usageLedger = ledger;
  const broadcasts: WsServerMessage[] = [];
  const uploadsDir = makeDir('sa-channel-uploads-');
  let adapter: FakeAdapter | null = null;
  const adapterOptions: FeishuAdapterFactoryOptions[] = [];
  const manager = new ChannelManager({
    db,
    orchestrator: orchestrator as unknown as Orchestrator,
    uploadsDir,
    broadcast: (msg) => {
      broadcasts.push(msg);
    },
    createFeishuAdapter: (opts) => {
      adapterOptions.push(opts);
      adapter = new FakeAdapter();
      return adapter;
    },
    streamThrottleMs: overrides.streamThrottleMs ?? 1,
    thinkingCardDelayMs: overrides.thinkingCardDelayMs ?? 1200,
    ...(overrides.homedir ? { homedir: overrides.homedir } : {}),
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
    ledger,
    manager,
    broadcasts,
    uploadsDir,
    adapterOptions,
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
  assert.ok(adapter.reactions.some((r) => r.emojiType === 'Typing'));
  assert.ok(!adapter.cards.some((c) => c.title.includes('处理中')));

  // /p unknown project lists available project names and does not dispatch.
  await adapter.receive({ text: '/p 不存在的项目 你好' });
  await flushAsync();
  assert.equal(orchestrator.sendCalls.length, 1);
  assert.ok(adapter.texts.some((t) => t.text.includes('未匹配到项目') && t.text.includes('演示项目')));
});

test('normal message with image attachment routes to Pelican, attaches Typing reaction, and sends final card once', async () => {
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
  assert.equal(adapter.cards.length, cardsBefore, 'no immediate ack card may be sent');
  assert.equal(adapter.reactions.length, 1);
  assert.equal(adapter.reactions[0].emojiType, 'Typing');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '截图里是登录报错，我来处理。',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();

  assert.equal(adapter.cards.length, cardsBefore + 1);
  const finalCard = adapter.cards.at(-1)!;
  assert.equal(finalCard.chatId, 'chat_p2p');
  assert.equal(finalCard.markdown, '截图里是登录报错，我来处理。');
  assert.equal(finalCard.opts?.statusTag, undefined);
  assert.equal(finalCard.title, '');
  assert.equal(finalCard.opts?.traceSteps, undefined);
  assert.equal(finalCard.opts?.footnote, undefined);
  assert.equal(adapter.removedReactions.length, 1);
  assert.equal(adapter.removedReactions[0].messageId, adapter.reactions[0].messageId);
  assert.equal(adapter.removedReactions[0].reactionId, 'reaction_1');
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

test('local (desktop) turn never consumes a pending Feishu turn nor sends to Feishu', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);

  // A Feishu ask registers a pending turn (Typing reaction) but no card yet.
  await adapter.receive({ text: '来自飞书的问题' });
  await flushAsync();
  const cardsAfterAsk = adapter.cards.length;
  assert.equal(adapter.reactions.length, 1);

  // A local turn finishes while the Feishu turn is still pending.
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '这是桌面端的回复。',
    isError: false,
    replyChannel: { channel: 'local' },
  });
  await flushAsync();

  assert.equal(adapter.cards.length, cardsAfterAsk, 'local turn must not send any card');
  assert.equal(adapter.removedReactions.length, 0, 'local turn must not clear the Feishu reaction');

  // The queued Feishu turn finishing afterwards replies to its own chat.
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '这是飞书问题的回复。',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsAfterAsk + 1);
  assert.equal(adapter.cards.at(-1)?.markdown, '这是飞书问题的回复。');
  assert.equal(adapter.removedReactions.length, 1);
  await manager.stop();
});

test('interleaved Feishu asks from two chats each reply to their own chat', async () => {
  const { db, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const cardsBefore = adapter.cards.length;

  await adapter.receive({ text: '聊天 A 的问题', chatId: 'chat_A' });
  await flushAsync();
  await adapter.receive({ text: '聊天 B 的问题', chatId: 'chat_B' });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsBefore, 'no immediate ack cards');
  assert.equal(adapter.reactions.length, 2);

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '给 B 的回复',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_B' },
  });
  await flushAsync();
  const cardB = adapter.cards.find((c) => c.chatId === 'chat_B');
  assert.ok(cardB, 'chat B turn must reply to chat B');
  assert.equal(cardB.markdown, '给 B 的回复');
  assert.ok(!adapter.cards.some((c) => c.chatId === 'chat_A'), 'no cross-chat reply');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '给 A 的回复',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_A' },
  });
  await flushAsync();
  const cardA = adapter.cards.find((c) => c.chatId === 'chat_A');
  assert.ok(cardA, 'chat A turn must reply to chat A');
  assert.equal(cardA.markdown, '给 A 的回复');
  assert.equal(adapter.removedReactions.length, 2);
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

test('onTurnDelta starts a streaming reply on first delta, pushes updates, and finalizes once', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const cardsBefore = adapter.cards.length;
  await adapter.receive({ text: '开始任务' });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsBefore, 'no ack card before first delta');
  assert.equal(adapter.reactions.length, 1);

  const deltaChannel = { channel: 'feishu', chatId: 'chat_p2p' };
  orchestrator.emitTurnDelta({ sessionId: pelican.id, projectId: pelican.projectId, role: 'commander', text: '1'.repeat(35), replyChannel: deltaChannel });
  await waitFor(() => adapter.streams.length === 1 && adapter.streams[0].deltas.includes('1'.repeat(35)));
  orchestrator.emitTurnDelta({ sessionId: pelican.id, projectId: pelican.projectId, role: 'commander', text: '1'.repeat(70), replyChannel: deltaChannel });
  await waitFor(() => adapter.streams[0].deltas.includes('1'.repeat(70)));

  const streamRec = adapter.streams[0];
  assert.equal(streamRec.started, true);
  assert.equal(streamRec.initialText, '1'.repeat(35));
  assert.equal(streamRec.opts.chatId, 'chat_p2p');
  assert.equal(streamRec.opts.throttleMs, 1);
  assert.equal(streamRec.opts.title, '鹈鹕助理 · 生成中');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '最终完整回复',
    isError: false,
    replyChannel: deltaChannel,
  });
  await flushAsync();
  await waitFor(() => Boolean(adapter.streams[0].finished));
  assert.equal(adapter.streams[0].finished?.finalText, '最终完整回复');
  assert.equal(adapter.streams[0].finished?.opts?.statusTag, undefined);
  assert.equal(adapter.streams[0].finished?.opts?.title, '');
  assert.equal(adapter.cards.length, cardsBefore, 'streaming must not send a static card');
  assert.equal(adapter.removedReactions.length, 1);
  await manager.stop();
});

test('final decision reply attaches A/B/C callback buttons with session context', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const cardsBefore = adapter.cards.length;
  await adapter.receive({ text: '请选择' });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsBefore);
  const markdown = ['### 待决策', '- A. 方案一', '- B. 方案二', '- C. 方案三'].join('\n');
  orchestrator.emitTurnFinished({
    session: pelican,
    text: markdown,
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();
  const card = adapter.cards.at(-1);
  assert.ok(card);
  assert.equal(card.markdown, markdown);
  assert.deepEqual(card.opts?.buttons?.map((b) => b.key), ['A', 'B', 'C']);
  assert.equal(card.opts?.buttons?.[0].value.kind, 'decision');
  assert.equal(card.opts?.buttons?.[0].value.choice, 'A');
  assert.equal(card.opts?.buttons?.[0].value.key, 'A');
  assert.equal(card.opts?.buttons?.[0].value.replyText, 'a');
  assert.equal(card.opts?.buttons?.[0].value.sessionId, pelican.id);
  assert.equal(card.opts?.buttons?.[0].value.projectId, GLOBAL_PROJECT_ID);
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

  const cardsBefore = adapter.cards.length;
  await adapter.receive({ text: '/p 文件项目 分析文件' });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsBefore, 'no immediate ack card');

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

  const finalCard = adapter.cards.find(
    (c) => c.chatId === 'chat_p2p' && c.markdown.includes('分析完成'),
  );
  assert.ok(finalCard, 'final card should contain cleaned markdown');
  assert.ok(!finalCard.markdown.includes('[[send-file:'));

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

test('ASR config persists provider/url/model, keeps old key on empty update, and never exposes plaintext', async () => {
  const { db, manager, adapterOptions } = await setup();
  const initial = manager.getFeishuStatus();
  assert.equal(initial.asrProvider, 'feishu');
  assert.equal(initial.asrBaseUrl, '');
  assert.equal(initial.asrModel, '');
  assert.equal(initial.hasAsrApiKey, false);

  const updated = await manager.updateFeishuConfig({
    asrProvider: 'openai',
    asrBaseUrl: ' https://api.example.com/v1 ',
    asrApiKey: 'sk-super-secret',
    asrModel: ' FunAudioLLM/SenseVoiceSmall ',
  });
  assert.equal(updated.asrProvider, 'openai');
  assert.equal(updated.asrBaseUrl, 'https://api.example.com/v1');
  assert.equal(updated.hasAsrApiKey, true);
  assert.equal(updated.asrModel, 'FunAudioLLM/SenseVoiceSmall');
  assert.ok(!JSON.stringify(updated).includes('sk-super-secret'));
  assert.ok(!('asrApiKey' in updated));
  assert.equal(adapterOptions.at(-1)?.asrProvider, 'openai');
  assert.equal(adapterOptions.at(-1)?.asrBaseUrl, 'https://api.example.com/v1');
  assert.equal(adapterOptions.at(-1)?.asrApiKey, 'sk-super-secret');
  assert.equal(adapterOptions.at(-1)?.asrModel, 'FunAudioLLM/SenseVoiceSmall');

  const stored = storedConfig(db);
  assert.equal(stored.asrProvider, 'openai');
  assert.equal(stored.asrBaseUrl, 'https://api.example.com/v1');
  assert.equal(stored.asrApiKey, 'sk-super-secret');
  assert.equal(stored.asrModel, 'FunAudioLLM/SenseVoiceSmall');

  const kept = await manager.updateFeishuConfig({ asrApiKey: '', asrModel: 'whisper-1' });
  assert.equal(kept.hasAsrApiKey, true);
  assert.equal(kept.asrModel, 'whisper-1');
  assert.equal(storedConfig(db).asrApiKey, 'sk-super-secret');
  assert.ok(!JSON.stringify(kept).includes('sk-super-secret'));
  await manager.stop();
});

test('voiceTranscript is rendered on the final streaming card via transcript option', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '帮我看看报错', voiceTranscript: '帮我看看报错' });
  await flushAsync();

  const deltaChannel = { channel: 'feishu', chatId: 'chat_p2p' };
  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '分析中',
    replyChannel: deltaChannel,
  });
  await waitFor(() => adapter.streams.length === 1 && adapter.streams[0].deltas.includes('分析中'));
  assert.equal(adapter.streams[0].opts.transcript, '帮我看看报错');

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '结论',
    isError: false,
    replyChannel: deltaChannel,
  });
  await flushAsync();
  await waitFor(() => Boolean(adapter.streams[0].finished));
  assert.equal(adapter.streams[0].finished?.opts?.transcript, '帮我看看报错');
  await manager.stop();
});

test('thinking timer pops a lightweight streaming card when no delta arrives in time', async () => {
  const { db, manager, adapter } = await setup({ thinkingCardDelayMs: 5 });
  await bindOwner(adapter, manager);
  db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '请稍等' });
  await waitFor(() => adapter.streams.length === 1 && adapter.streams[0].started);
  assert.equal(adapter.streams[0].initialText, "<font color='grey'>思考中…</font>");
  await manager.stop();
});

test('[[confirm:...]] directive is stripped into confirm buttons and confirm callbacks dispatch', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '执行计划' });
  await flushAsync();
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '准备继续执行？\n[[confirm:继续|取消]]',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();

  const card = adapter.cards.at(-1)!;
  assert.ok(card);
  assert.ok(!card.markdown.includes('[[confirm:'));
  assert.equal(card.markdown, '准备继续执行？');
  assert.deepEqual(card.opts?.buttons?.map((b) => b.label), ['继续', '取消']);
  const confirmButton = card.opts?.buttons?.[0];
  assert.ok(confirmButton);
  assert.equal(confirmButton.value.kind, 'confirm');
  assert.equal(confirmButton.value.key, 'confirm');
  assert.equal(confirmButton.value.choice, '继续');
  assert.equal(confirmButton.value.replyText, '继续');
  assert.equal(confirmButton.value.sessionId, pelican.id);
  assert.equal(confirmButton.value.projectId, GLOBAL_PROJECT_ID);

  const result = await adapter.emitCardAction({
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: card.messageId,
    value: confirmButton.value,
  });
  await flushAsync();
  assert.equal(result?.toast?.type, 'success');
  assert.equal(orchestrator.sendCalls.at(-1)?.text, '继续');
  await manager.stop();
});

test('card callbacks accept key-only payloads for decision buttons', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  const ack = await adapter.sendMarkdownCard('chat_p2p', '测试决策', '### 待决策\n- A. 选择');
  const result = await adapter.emitCardAction({
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: ack.messageId,
    value: {
      kind: 'decision',
      key: 'A',
      replyText: 'a',
      sessionId: pelican.id,
      projectId: GLOBAL_PROJECT_ID,
    },
  });
  await flushAsync();
  assert.equal(result?.toast?.type, 'success');
  assert.equal(orchestrator.sendCalls.at(-1)?.text, 'a');
  await manager.stop();
});

test('formatCommanderFootnote formats complete fields and omits missing ones cleanly', () => {
  assert.equal(
    formatCommanderFootnote({ projectName: 'super-agent', branch: 'dev', durationMs: 4800 }),
    'Commander · super-agent (dev) · 4.8s',
  );
  assert.equal(
    formatCommanderFootnote({ projectName: 'super-agent', durationMs: 3100 }),
    'Commander · super-agent · 3.1s',
  );
  assert.equal(
    formatCommanderFootnote({ projectName: 'super-agent', branch: 'dev', durationMs: Number.NaN }),
    'Commander · super-agent (dev)',
  );
  assert.equal(
    formatCommanderFootnote({ projectName: null, branch: '', durationMs: null }),
    'Commander',
  );
  const partial = formatCommanderFootnote({ branch: 'dev' });
  assert.equal(partial, 'Commander · dev');
  assert.ok(!/undefined|null|NaN|\(\)/.test(partial));
});

test('Commander deep reply threads progress, folded trace steps, and footnote through the stream', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const repo = makeDir('sa-channel-cmd-');
  const project = db.createProject({ name: 'super-agent', repoPath: repo, defaultBranch: 'dev' });
  const commander = db.ensureCommanderSession(project);
  orchestrator.metadata = [makeProjectMetadata(project, ['sa'])];
  const cardsBefore = adapter.cards.length;

  await adapter.receive({ text: '/p super-agent 帮我梳理方案' });
  await flushAsync();
  assert.equal(orchestrator.sendCalls.length, 1);

  const replyChannel = { channel: 'feishu', chatId: 'chat_p2p' };
  orchestrator.emitTurnDelta({
    sessionId: commander.id,
    projectId: commander.projectId,
    role: 'commander',
    text: '',
    tool: 'read_file',
    progressText: '思考中：读取项目文件',
    replyChannel,
  });
  await waitFor(
    () =>
      adapter.streams.length === 1 &&
      adapter.streams[0].progresses.includes("<font color='grey'>正在读取项目文件…</font>"),
  );
  assert.equal(adapter.cards.length, cardsBefore, 'progress updates stream instead of static cards');

  const commanderSession = db.getSession(commander.id)!;
  orchestrator.emitTurnFinished({
    session: commanderSession,
    text: '方案已经梳理完成。',
    isError: false,
    durationMs: 4800,
    replyChannel,
  });
  await flushAsync();
  await waitFor(() => Boolean(adapter.streams[0].finished));

  const finishedOpts = adapter.streams[0].finished?.opts;
  assert.equal(adapter.streams[0].finished?.finalText, '方案已经梳理完成。');
  assert.deepEqual(finishedOpts?.traceSteps, ['调用工具：read_file']);
  assert.equal(finishedOpts?.toolCallCount, 1);
  assert.equal(finishedOpts?.durationMs, 4800);
  assert.equal(finishedOpts?.footnote, 'Commander · super-agent (dev) · 4.8s');
  assert.equal(finishedOpts?.statusTag, undefined);
  assert.equal(finishedOpts?.title, '');
  assert.equal(adapter.removedReactions.length, 1);
  await manager.stop();
  fs.rmSync(repo, { recursive: true, force: true });
});

test('Pelican quick reply stays footnote-free and trace-free without a collapsible panel', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '在吗' });
  await flushAsync();

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '在的。',
    isError: false,
    durationMs: 5200,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await flushAsync();

  const card = adapter.cards.at(-1)!;
  assert.equal(card.markdown, '在的。');
  assert.equal(card.title, '');
  assert.equal(card.opts?.statusTag, undefined);
  assert.equal(card.opts?.traceSteps, undefined);
  assert.equal(card.opts?.footnote, undefined);
  await manager.stop();
});

/* ============================================================
   Queued message card flow (Wave 2)
   ============================================================ */

test('direct message (queued:false) keeps Typing + streaming placeholder behavior', async () => {
  const { db, manager, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 5,
  });
  await bindOwner(adapter, manager);
  db.ensureCommanderSession(db.getGlobalProject()!);

  await adapter.receive({ text: '直接执行的消息' });
  await waitFor(() => adapter.streams.length === 1 && adapter.streams[0].started);
  assert.equal(adapter.reactions.length, 1);
  assert.equal(adapter.reactions[0].emojiType, 'Typing');
  assert.equal(adapter.streams[0].initialText, "<font color='grey'>思考中…</font>");
  assert.ok(
    !adapter.cards.some((c) => c.markdown.includes('已加入队列')),
    'immediate message must not send a queued card',
  );
  await manager.stop();
});

test('stream progress maps tools/stages to grey status before text and real delta takes over', async () => {
  const { db, manager, orchestrator, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 1000,
  });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  await adapter.receive({ text: '看看项目' });
  await flushAsync();
  const replyChannel = { channel: 'feishu', chatId: 'chat_p2p' };

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '',
    tool: 'list_projects_metadata',
    replyChannel,
  });
  await waitFor(() => adapter.streams.length === 1 && adapter.streams[0].progresses.length >= 1);
  assert.equal(
    adapter.streams[0].initialText,
    "<font color='grey'>正在查看项目列表…</font>",
  );
  assert.ok(
    adapter.streams[0].progresses.includes("<font color='grey'>正在查看项目列表…</font>"),
  );

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '',
    progressText: '正在派发任务',
    replyChannel,
  });
  await waitFor(() =>
    adapter.streams[0].progresses.includes("<font color='grey'>正在派发任务…</font>"),
  );

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '真实正文',
    replyChannel,
  });
  await waitFor(() => adapter.streams[0].deltas.includes('真实正文'));
  assert.equal(adapter.streams[0].progresses.at(-1), '');
  await manager.stop();
});

test('queued takeover shows grey tool progress then real text replaces it without residue', async () => {
  const { db, manager, orchestrator, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 5,
  });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  orchestrator.forceQueued = true;
  await adapter.receive({ text: '排队进度' });
  await flushAsync();
  const queuedCard = adapter.cards.at(-1)!;
  const item = orchestrator.getSessionQueue(pelican.id)[0]!;
  await orchestrator.emitQueuedMessageStarted({
    sessionId: pelican.id,
    item,
    queueItemId: item.id,
    reason: 'dequeue',
  });
  await flushAsync();
  const replyChannel = { channel: 'feishu', chatId: 'chat_p2p' };

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '',
    tool: 'list_projects_metadata',
    replyChannel,
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) =>
        u.messageId === queuedCard.messageId &&
        u.markdown === "<font color='grey'>正在查看项目列表…</font>",
    ),
  );

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '',
    progressText: 'dispatch_operator',
    replyChannel,
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) =>
        u.messageId === queuedCard.messageId &&
        u.markdown === "<font color='grey'>正在派发任务…</font>",
    ),
  );

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '真实正文',
    replyChannel,
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) => u.messageId === queuedCard.messageId && u.markdown === '真实正文',
    ),
  );
  const lastUpdate = adapter.updates.filter((u) => u.messageId === queuedCard.messageId).at(-1);
  assert.equal(lastUpdate?.markdown, '真实正文');
  await manager.stop();
});

test('queued message (queued:true) attaches no Typing and sends an interactive queued card', async () => {
  const { db, manager, orchestrator, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 5,
  });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  orchestrator.forceQueued = true;
  const cardsBefore = adapter.cards.length;

  await adapter.receive({ text: '排队问题' });
  await flushAsync();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(adapter.reactions.length, 0, 'queued message must not add Typing');
  assert.equal(adapter.streams.length, 0, 'queued message must not start a processing stream');
  assert.equal(adapter.cards.length, cardsBefore + 1);
  const queuedCard = adapter.cards.at(-1)!;
  assert.equal(queuedCard.chatId, 'chat_p2p');
  assert.equal(queuedCard.title, '');
  assert.equal(
    queuedCard.markdown,
    "<font color='grey'>已加入队列（第 1 位），等待当前任务完成</font>",
  );
  assert.equal(
    queuedCard.opts?.replyToMessageId,
    orchestrator.sendCalls[0]?.options?.replyChannel?.messageId,
  );
  assert.ok(!queuedCard.markdown.includes('正在处理中'));

  const item = orchestrator.getSessionQueue(pelican.id)[0]!;
  const buttons = queuedCard.opts?.buttons ?? [];
  assert.deepEqual(
    buttons.map((b) => b.label),
    ['插队执行', '取消排队'],
  );
  assert.equal(buttons[0]?.value.action, 'queue_interrupt');
  assert.equal(buttons[0]?.value.sessionId, pelican.id);
  assert.equal(buttons[0]?.value.queueItemId, item.id);
  assert.equal(buttons[1]?.value.action, 'queue_cancel');
  assert.equal(buttons[1]?.value.sessionId, pelican.id);
  assert.equal(buttons[1]?.value.queueItemId, item.id);
  await manager.stop();
});

test('queue_cancel removes the item, rewrites the card in place, and is idempotent', async () => {
  const { db, manager, orchestrator, adapter } = await setup({ streamThrottleMs: 1 });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  orchestrator.forceQueued = true;
  await adapter.receive({ text: '取消我' });
  await flushAsync();

  const queuedCard = adapter.cards.at(-1)!;
  const item = orchestrator.getSessionQueue(pelican.id)[0]!;
  const event: IMCardActionEvent = {
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: queuedCard.messageId,
    value: {
      action: 'queue_cancel',
      sessionId: pelican.id,
      queueItemId: item.id,
    },
  };

  const first = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(first?.toast?.type, 'success');
  assert.deepEqual(orchestrator.removedQueueItems, [
    { sessionId: pelican.id, itemId: item.id },
  ]);
  assert.deepEqual(orchestrator.getSessionQueue(pelican.id), []);
  const update = adapter.updates.at(-1)!;
  assert.equal(update.messageId, queuedCard.messageId);
  assert.equal(update.markdown, "<font color='grey'>已取消排队</font>");
  assert.deepEqual(update.opts?.buttons, []);
  assert.equal(orchestrator.sendCalls.length, 1, 'cancel must not dispatch LLM text');

  const second = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(second?.toast?.type, 'info');
  assert.ok(second?.toast?.content.includes('该消息已开始处理或已取消'));
  assert.equal(orchestrator.removedQueueItems.length, 1, 'second click must not touch queue');
  assert.equal(orchestrator.sendCalls.length, 1);
  await manager.stop();
});

test('queue_interrupt steers the item, rewrites the card, and final reply reuses the same card', async () => {
  const { db, manager, orchestrator, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 5,
  });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  orchestrator.forceQueued = true;
  await adapter.receive({ text: '插队问题' });
  await flushAsync();

  const queuedCard = adapter.cards.at(-1)!;
  const item = orchestrator.getSessionQueue(pelican.id)[0]!;
  const event: IMCardActionEvent = {
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: queuedCard.messageId,
    value: {
      action: 'queue_interrupt',
      sessionId: pelican.id,
      queueItemId: item.id,
    },
  };

  const first = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(first?.toast?.type, 'success');
  assert.deepEqual(orchestrator.steeredQueueItems, [
    { sessionId: pelican.id, itemId: item.id },
  ]);
  assert.deepEqual(orchestrator.getSessionQueue(pelican.id), []);

  const interruptUpdate = adapter.updates.find(
    (u) =>
      u.messageId === queuedCard.messageId &&
      u.markdown === "<font color='grey'>正在插队处理中…</font>",
  );
  assert.ok(interruptUpdate, 'card must switch to grey 正在插队处理中…');
  assert.deepEqual(interruptUpdate?.opts?.buttons, []);
  assert.equal(adapter.reactions.length, 1);
  assert.equal(adapter.reactions[0].emojiType, 'Typing');
  assert.equal(
    adapter.reactions[0].messageId,
    orchestrator.sendCalls[0]?.options?.replyChannel?.messageId,
  );

  const second = await adapter.emitCardAction(event);
  await flushAsync();
  assert.equal(second?.toast?.type, 'info');
  assert.equal(orchestrator.steeredQueueItems.length, 1, 'double click must not steer twice');

  const cardsBeforeFinish = adapter.cards.length;
  orchestrator.emitTurnFinished({
    session: pelican,
    text: '插队最终回复',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) => u.messageId === queuedCard.messageId && u.markdown === '插队最终回复',
    ),
  );
  assert.equal(adapter.cards.length, cardsBeforeFinish, 'no duplicate reply card');
  assert.equal(adapter.removedReactions.length, 1);
  await manager.stop();
});

test('normal dequeue takes over the queued card and multiple queued messages stay isolated', async () => {
  const { db, manager, orchestrator, adapter } = await setup({
    streamThrottleMs: 1,
    thinkingCardDelayMs: 5,
  });
  await bindOwner(adapter, manager);
  const pelican = db.ensureCommanderSession(db.getGlobalProject()!);
  orchestrator.forceQueued = true;
  const cardsBefore = adapter.cards.length;

  await adapter.receive({ text: '第一条排队', chatId: 'chat_p2p' });
  await flushAsync();
  await adapter.receive({ text: '第二条排队', chatId: 'chat_p2p' });
  await flushAsync();

  const items = orchestrator.getSessionQueue(pelican.id);
  assert.equal(items.length, 2);
  const card1 = adapter.cards[cardsBefore]!;
  const card2 = adapter.cards[cardsBefore + 1]!;
  assert.equal(card1.markdown, "<font color='grey'>已加入队列（第 1 位），等待当前任务完成</font>");
  assert.equal(card2.markdown, "<font color='grey'>已加入队列（第 2 位），等待当前任务完成</font>");
  assert.equal(card1.messageId !== card2.messageId, true);
  assert.equal(adapter.reactions.length, 0);

  await orchestrator.emitQueuedMessageStarted({
    sessionId: pelican.id,
    item: items[0]!,
    queueItemId: items[0]!.id,
    reason: 'dequeue',
  });
  await flushAsync();
  assert.ok(
    adapter.updates.some(
      (u) =>
        u.messageId === card1.messageId &&
        u.markdown === "<font color='grey'>思考中…</font>" &&
        (u.opts?.buttons ?? []).length === 0,
    ),
  );
  assert.ok(
    !adapter.updates.some((u) => u.messageId === card2.messageId),
    'second queued card must stay untouched while first runs',
  );
  assert.equal(adapter.reactions.length, 1);

  orchestrator.emitTurnDelta({
    sessionId: pelican.id,
    projectId: pelican.projectId,
    role: 'commander',
    text: '部分输出',
    progressText: '正在调用工具：read_file',
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) => u.messageId === card1.messageId && u.markdown.includes('部分输出'),
    ),
  );
  assert.ok(
    !adapter.updates.some((u) => u.messageId === card2.messageId),
    'delta must not leak into second queued card',
  );

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '第一条完成',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) => u.messageId === card1.messageId && u.markdown === '第一条完成',
    ),
  );
  assert.equal(adapter.removedReactions.length, 1);
  assert.equal(adapter.cards.length, cardsBefore + 2, 'no duplicate reply card for first');

  await orchestrator.emitQueuedMessageStarted({
    sessionId: pelican.id,
    item: items[1]!,
    queueItemId: items[1]!.id,
    reason: 'dequeue',
  });
  await flushAsync();
  assert.ok(
    adapter.updates.some(
      (u) => u.messageId === card2.messageId && u.markdown === "<font color='grey'>思考中…</font>",
    ),
  );
  assert.equal(adapter.reactions.length, 2);

  orchestrator.emitTurnFinished({
    session: pelican,
    text: '第二条完成',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() =>
    adapter.updates.some(
      (u) => u.messageId === card2.messageId && u.markdown === '第二条完成',
    ),
  );
  assert.equal(adapter.cards.length, cardsBefore + 2, 'no duplicate reply cards at all');
  assert.equal(adapter.removedReactions.length, 2);
  await manager.stop();
});

test('notifyOwner sends a lightweight card to the bound owner chat when connected', async () => {
  const { manager, adapter } = await setup();
  await bindOwner(adapter, manager);
  const cardsBefore = adapter.cards.length;

  const result = await manager.notifyOwner({
    markdown: '**重启成功**，新版已就绪',
    title: '服务重启',
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.chatId, 'chat_p2p');
  assert.ok(result.messageId);
  const card = adapter.cards[cardsBefore];
  assert.ok(card, 'notifyOwner must send a card');
  assert.equal(card.chatId, 'chat_p2p');
  assert.equal(card.title, '服务重启');
  assert.equal(card.markdown, '**重启成功**，新版已就绪');
  assert.equal(card.messageId, result.messageId);
  await manager.stop();
});

test('notifyOwner returns 400 for empty content and prefers markdown over text', async () => {
  const { manager, adapter } = await setup();
  await bindOwner(adapter, manager);

  const empty = await manager.notifyOwner({ text: '   ' });
  assert.deepEqual(empty, { ok: false, status: 400, error: '通知内容不能为空' });
  const cardsBefore = adapter.cards.length;
  const fromMarkdown = await manager.notifyOwner({ markdown: 'md内容', text: 'text内容' });
  assert.equal(fromMarkdown.ok, true);
  assert.equal(adapter.cards[cardsBefore]!.markdown, 'md内容');
  const fromText = await manager.notifyOwner({ text: '纯文本内容' });
  assert.equal(fromText.ok, true);
  assert.equal(adapter.cards[cardsBefore + 1]!.markdown, '纯文本内容');
  await manager.stop();
});

test('notifyOwner returns 503 when Feishu channel is not connected', async () => {
  const { manager, adapter } = await setup();
  await bindOwner(adapter, manager);
  await manager.updateFeishuConfig({ enabled: false });

  const result = await manager.notifyOwner({ markdown: '重启成功' });
  assert.deepEqual(result, { ok: false, status: 503, error: '飞书通道尚未连接' });
});

test('notifyOwner returns 409 when no owner chat is bound', async () => {
  const { manager, adapter } = await setup();

  const result = await manager.notifyOwner({ markdown: '重启成功' });
  assert.deepEqual(result, { ok: false, status: 409, error: '尚未绑定飞书主人会话' });
  assert.equal(adapter.cards.length, 0);
  await manager.stop();
});

test('notifyOwner truncates content beyond 4000 chars and maps send failures to 502', async () => {
  const { manager, adapter } = await setup();
  await bindOwner(adapter, manager);
  const cardsBefore = adapter.cards.length;

  const long = await manager.notifyOwner({ markdown: 'a'.repeat(4100) });
  assert.equal(long.ok, true);
  assert.equal(adapter.cards[cardsBefore]!.markdown.length, 4000);

  adapter.cardSendError = new Error('feishu send failed');
  const failed = await manager.notifyOwner({ markdown: '重启成功' });
  assert.deepEqual(failed, { ok: false, status: 502, error: 'feishu send failed' });
  await manager.stop();
});

test('normalizeOutboundFilePath handles quotes, file URLs, Windows slashes, and repo-relative paths', () => {
  assert.equal(
    normalizeOutboundFilePath('"C:\\Users\\demo\\Pictures\\a b.png"'),
    'C:/Users/demo/Pictures/a b.png',
  );
  assert.equal(normalizeOutboundFilePath("'/tmp/a.png'"), '/tmp/a.png');
  assert.equal(
    normalizeOutboundFilePath('/C:/Users/demo/Desktop/a.png'),
    'C:/Users/demo/Desktop/a.png',
  );
  assert.equal(normalizeOutboundFilePath('/D:\\work\\out.pdf'), 'D:/work/out.pdf');
  assert.equal(
    normalizeOutboundFilePath('file:///C:/Users/demo/My%20Pictures/a.png'),
    'C:/Users/demo/My Pictures/a.png',
  );
  assert.equal(normalizeOutboundFilePath('file:///tmp/my%20file.txt'), '/tmp/my file.txt');
  assert.equal(
    normalizeOutboundFilePath('reports/out.png', { repoPath: '/repo/project' }),
    '/repo/project/reports/out.png',
  );
  assert.equal(
    normalizeOutboundFilePath('reports\\out.png', { repoPath: 'C:\\repo' }),
    'C:/repo/reports/out.png',
  );
});

test('extractOutboundFileMarkers ignores fenced/inline code and normalizes markers', () => {
  const markdown = [
    '说明：',
    '```',
    '[[send-file:/tmp/in-fence.pdf]]',
    '```',
    '~~~txt',
    '[[send-file:/tmp/in-tilde.pdf]]',
    '~~~',
    '正文示例 `[[send-file:/tmp/in-inline.pdf]]` 不触发。',
    '[[send-file:"/tmp/real file.pdf"]]',
    '[[send-file:relative/a.png]]',
  ].join('\n');
  const { cleanedMarkdown, filePaths } = extractOutboundFileMarkers(markdown, {
    repoPath: '/repo',
  });
  assert.deepEqual(filePaths, ['/tmp/real file.pdf', '/repo/relative/a.png']);
  assert.ok(cleanedMarkdown.includes('[[send-file:/tmp/in-fence.pdf]]'));
  assert.ok(cleanedMarkdown.includes('[[send-file:/tmp/in-tilde.pdf]]'));
  assert.ok(cleanedMarkdown.includes('`[[send-file:/tmp/in-inline.pdf]]`'));
  assert.ok(!cleanedMarkdown.includes('real file.pdf'));
  assert.equal(extractSendFiles, extractOutboundFileMarkers);
});

function createFakeResolveDeps(overrides: {
  isFile?: boolean;
  size?: number;
  statError?: NodeJS.ErrnoException;
  realpath?: (p: string) => Promise<string>;
} = {}) {
  return {
    uploadsDir: '/uploads',
    repoPath: '/repo',
    homedir: '/home/demo',
    platform: 'linux' as const,
    stat: async () => {
      if (overrides.statError) throw overrides.statError;
      return {
        isFile: () => overrides.isFile ?? true,
        size: overrides.size ?? 1024,
      };
    },
    realpath: overrides.realpath ?? (async (p: string) => p),
  };
}

test('resolveAllowedSendFilePath allows personal dirs only for the global session', async () => {
  const deps = createFakeResolveDeps();
  const globalOk = await resolveAllowedSendFilePath('/home/demo/Pictures/shot.png', {
    ...deps,
    projectId: GLOBAL_PROJECT_ID,
  });
  assert.deepEqual(globalOk, {
    ok: true,
    filePath: '/home/demo/Pictures/shot.png',
  });

  const projectDenied = await resolveAllowedSendFilePath('/home/demo/Pictures/shot.png', {
    ...deps,
    projectId: 'proj-1',
  });
  assert.equal(projectDenied.ok, false);
  if (!projectDenied.ok) assert.equal(projectDenied.code, 'outside_allowed_dirs');

  const repoOk = await resolveAllowedSendFilePath('/repo/docs/out.pdf', {
    ...deps,
    projectId: 'proj-1',
  });
  assert.deepEqual(repoOk, { ok: true, filePath: '/repo/docs/out.pdf' });

  const uploadsOk = await resolveAllowedSendFilePath('/uploads/a.txt', {
    ...deps,
    projectId: 'proj-1',
  });
  assert.equal(uploadsOk.ok, true);

  const downloadsOk = await resolveAllowedSendFilePath('/home/demo/Downloads/a.zip', {
    ...deps,
    projectId: GLOBAL_PROJECT_ID,
  });
  assert.equal(downloadsOk.ok, true);
});

test('resolveAllowedSendFilePath compares Windows paths case-insensitively', async () => {
  const result = await resolveAllowedSendFilePath('c:/users/demo/pictures/Shot.PNG', {
    uploadsDir: 'C:\\uploads',
    repoPath: 'C:\\repo',
    projectId: GLOBAL_PROJECT_ID,
    homedir: 'C:\\Users\\Demo',
    platform: 'win32',
    stat: async () => ({ isFile: () => true, size: 100 }),
    realpath: async (p: string) => p,
  });
  assert.equal(result.ok, true);
});

test('resolveAllowedSendFilePath blocks hidden dot segments and credential files everywhere', async () => {
  const deps = createFakeResolveDeps();
  const cases = [
    '/repo/.env',
    '/home/demo/.ssh/id_rsa',
    '/home/demo/Pictures/private.key',
    '/uploads/cert.pem',
    '/repo/.ssh/id_ed25519',
    '/uploads/archive.pfx',
    '/repo/bundle.kdbx',
    '/home/demo/Desktop/id_ed25519.pub',
  ];
  for (const filePath of cases) {
    const result = await resolveAllowedSendFilePath(filePath, {
      ...deps,
      projectId: GLOBAL_PROJECT_ID,
    });
    assert.equal(result.ok, false, filePath);
    if (!result.ok) assert.equal(result.code, 'sensitive_file', filePath);
  }
  assert.ok(detectSensitiveSendFile('/repo/.env'));
  assert.equal(detectSensitiveSendFile('/repo/normal.txt'), null);
});

test('resolveAllowedSendFilePath reports not_found/not_file/too_large and symlink escapes', async () => {
  const base = {
    uploadsDir: '/uploads',
    repoPath: '/repo',
    projectId: 'proj-1',
    platform: 'linux' as const,
  };
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const missing = await resolveAllowedSendFilePath('/repo/missing.pdf', {
    ...base,
    ...createFakeResolveDeps({ statError: enoent }),
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'not_found');
    assert.ok(missing.reason.includes('文件不存在'));
  }

  const notFile = await resolveAllowedSendFilePath('/repo/folder', {
    ...base,
    ...createFakeResolveDeps({ isFile: false, size: 0 }),
  });
  assert.equal(notFile.ok, false);
  if (!notFile.ok) assert.equal(notFile.code, 'not_file');

  const empty = await resolveAllowedSendFilePath('/repo/empty.txt', {
    ...base,
    ...createFakeResolveDeps({ size: 0 }),
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.ok(empty.reason.includes('0 字节'));

  const huge = await resolveAllowedSendFilePath('/repo/huge.bin', {
    ...base,
    ...createFakeResolveDeps({ size: 30 * 1024 * 1024 + 1 }),
  });
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.code, 'too_large');

  const escaped = await resolveAllowedSendFilePath('/repo/link.txt', {
    ...base,
    ...createFakeResolveDeps({
      size: 12,
      realpath: async (p: string) => (p === '/repo/link.txt' ? '/etc/shadow' : p),
    }),
  });
  assert.equal(escaped.ok, false);
  if (!escaped.ok) assert.equal(escaped.code, 'outside_allowed_dirs');
});

test('resolveAllowedSendFilePath allows dot-prefixed roots but still blocks hidden entries inside', async () => {
  const deps = {
    uploadsDir: '/home/alice/.super-agent/uploads',
    repoPath: '/home/alice/.local/share/SuperAgent/global-workspace',
    projectId: 'proj-1',
    homedir: '/home/alice',
    platform: 'linux' as const,
    stat: async () => ({ isFile: () => true, size: 128 }),
    realpath: async (p: string) => p,
  };

  const inUploads = await resolveAllowedSendFilePath(
    '/home/alice/.super-agent/uploads/report.pdf',
    deps,
  );
  assert.deepEqual(inUploads, {
    ok: true,
    filePath: '/home/alice/.super-agent/uploads/report.pdf',
  });

  const inRepo = await resolveAllowedSendFilePath(
    '/home/alice/.local/share/SuperAgent/global-workspace/ok.txt',
    deps,
  );
  assert.deepEqual(inRepo, {
    ok: true,
    filePath: '/home/alice/.local/share/SuperAgent/global-workspace/ok.txt',
  });

  const hiddenEnv = await resolveAllowedSendFilePath(
    '/home/alice/.super-agent/uploads/.env',
    deps,
  );
  assert.equal(hiddenEnv.ok, false);
  if (!hiddenEnv.ok) assert.equal(hiddenEnv.code, 'sensitive_file');

  const hiddenNested = await resolveAllowedSendFilePath(
    '/home/alice/.local/share/SuperAgent/global-workspace/.hidden/a.txt',
    deps,
  );
  assert.equal(hiddenNested.ok, false);
  if (!hiddenNested.ok) assert.equal(hiddenNested.code, 'sensitive_file');

  const hiddenFile = await resolveAllowedSendFilePath(
    '/home/alice/.super-agent/uploads/.secret.txt',
    deps,
  );
  assert.equal(hiddenFile.ok, false);
  if (!hiddenFile.ok) assert.equal(hiddenFile.code, 'sensitive_file');

  const symlinkIntoHidden = await resolveAllowedSendFilePath(
    '/home/alice/.super-agent/uploads/link.pdf',
    {
      ...deps,
      realpath: async (p: string) =>
        p === '/home/alice/.super-agent/uploads/link.pdf'
          ? '/home/alice/.super-agent/uploads/.hidden/x.pdf'
          : p,
    },
  );
  assert.equal(symlinkIntoHidden.ok, false);
  if (!symlinkIntoHidden.ok) assert.equal(symlinkIntoHidden.code, 'sensitive_file');

  const outsideSensitiveDir = await resolveAllowedSendFilePath(
    '/home/alice/.ssh/id_rsa',
    deps,
  );
  assert.equal(outsideSensitiveDir.ok, false);
  if (!outsideSensitiveDir.ok) assert.equal(outsideSensitiveDir.code, 'sensitive_file');

  const outsideNormal = await resolveAllowedSendFilePath('/etc/passwd', deps);
  assert.equal(outsideNormal.ok, false);
  if (!outsideNormal.ok) assert.equal(outsideNormal.code, 'outside_allowed_dirs');

  assert.equal(
    detectSensitiveSendFile(
      '/home/alice/.super-agent/uploads/report.pdf',
      '/home/alice/.super-agent/uploads',
    ),
    null,
  );
  assert.ok(
    detectSensitiveSendFile(
      '/home/alice/.super-agent/uploads/.env',
      '/home/alice/.super-agent/uploads',
    ),
  );
});

test('global assistant can send files from personal Pictures while project sessions cannot', async () => {
  const home = makeDir('sa-channel-home-');
  const repo = makeDir('sa-channel-repo-');
  const { db, globalProject, manager, orchestrator, adapter, uploadsDir } = await setup({
    homedir: home,
  });
  await bindOwner(adapter, manager);
  const pictures = path.join(home, 'Pictures');
  await fs.promises.mkdir(pictures, { recursive: true });
  const picture = path.join(pictures, 'photo.png');
  await fs.promises.writeFile(picture, 'img');

  const globalCommander = db.ensureCommanderSession(globalProject);
  orchestrator.emitTurnFinished({
    session: globalCommander,
    text: `已完成\n[[send-file:${picture}]]`,
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() => adapter.sentFiles.length >= 1);
  await flushAsync();
  assert.equal(adapter.sentFiles[0]?.filePath, await fs.promises.realpath(picture));

  const project = db.createProject({ name: '项目A', repoPath: repo });
  const commander = db.ensureCommanderSession(project);
  orchestrator.metadata = [makeProjectMetadata(project)];
  adapter.sentFiles.length = 0;
  const textsBefore = adapter.texts.length;
  orchestrator.emitTurnFinished({
    session: commander,
    text: `[[send-file:${picture}]]`,
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() => adapter.texts.length > textsBefore);
  await flushAsync();
  assert.equal(adapter.sentFiles.length, 0);
  assert.ok(
    adapter.texts
      .slice(textsBefore)
      .some(
        (t) => t.text.includes('文件发送失败（photo.png）') && t.text.includes('允许发送的目录'),
      ),
  );

  await manager.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('outbound file failures (sensitive, missing, API error) always notify the Feishu chat', async () => {
  const { db, manager, orchestrator, adapter, uploadsDir } = await setup();
  await bindOwner(adapter, manager);
  const repo = makeDir('sa-channel-repo-');
  const project = db.createProject({ name: '项目B', repoPath: repo });
  const commander = db.ensureCommanderSession(project);
  orchestrator.metadata = [makeProjectMetadata(project)];
  const envFile = path.join(repo, '.env');
  const keyFile = path.join(repo, 'secret.key');
  const missing = path.join(repo, 'missing.pdf');
  const failingFile = path.join(repo, 'api-fail.pdf');
  await fs.promises.writeFile(envFile, 'SECRET=1');
  await fs.promises.writeFile(keyFile, 'KEY');
  await fs.promises.writeFile(failingFile, 'pdf');
  adapter.failSendFileFor.add(path.basename(failingFile));

  orchestrator.emitTurnFinished({
    session: commander,
    text: [
      `[[send-file:${envFile}]]`,
      `[[send-file:${keyFile}]]`,
      `[[send-file:${missing}]]`,
      `[[send-file:${failingFile}]]`,
    ].join('\n'),
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() => adapter.texts.filter((t) => t.text.includes('文件发送失败')).length >= 4);
  const failureTexts = adapter.texts.filter((t) => t.text.includes('文件发送失败'));
  assert.ok(failureTexts.some((t) => t.text.includes('.env') && t.text.includes('敏感')));
  assert.ok(failureTexts.some((t) => t.text.includes('secret.key') && t.text.includes('敏感')));
  assert.ok(failureTexts.some((t) => t.text.includes('missing.pdf') && t.text.includes('文件不存在')));
  assert.ok(
    failureTexts.some(
      (t) => t.text.includes('api-fail.pdf') && t.text.includes('30 MB 发送上限'),
    ),
  );
  assert.ok(!adapter.sentFiles.some((f) => path.basename(f.filePath) === '.env'));
  assert.ok(!adapter.sentFiles.some((f) => path.basename(f.filePath) === 'secret.key'));

  await manager.stop();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('send-file markers inside code blocks or inline code are not sent', async () => {
  const { db, globalProject, manager, orchestrator, adapter, uploadsDir } = await setup();
  await bindOwner(adapter, manager);
  const actual = path.join(uploadsDir, 'ok.txt');
  await fs.promises.writeFile(actual, 'ok');
  const commander = db.ensureCommanderSession(globalProject);
  const cardsBefore = adapter.cards.length;
  orchestrator.emitTurnFinished({
    session: commander,
    text: [
      '示例：`[[send-file:' + actual + ']]`',
      '```',
      `[[send-file:${actual}]]`,
      '```',
    ].join('\n'),
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(() => adapter.cards.length > cardsBefore);
  await flushAsync();
  const card = adapter.cards[cardsBefore];
  assert.ok(card);
  assert.ok(card.markdown.includes('[[send-file:'));
  assert.equal(adapter.sentFiles.length, 0);
  await manager.stop();
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('/usage and /用量 7d reply with usage cards directly without calling the model', async () => {
  const { globalProject, manager, ledger, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const now = Date.now();
  const base = {
    projectId: globalProject.id,
    role: 'pelican' as const,
    channel: 'feishu' as const,
    nodeId: 'node-a',
    harnessId: 'claude-code',
    adapterId: 'claude-code',
    modelId: 'claude-sonnet',
  };
  ledger.recordTurn({
    ...base,
    createdAt: new Date(now).toISOString(),
    sessionId: 'usage-today',
    usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200 },
  });
  ledger.recordTurn({
    ...base,
    createdAt: new Date(now - 3 * 24 * 3600 * 1000).toISOString(),
    sessionId: 'usage-3d',
    usage: { inputTokens: 500, outputTokens: 300 },
  });
  ledger.recordTurn({
    ...base,
    createdAt: new Date(now - 10 * 24 * 3600 * 1000).toISOString(),
    sessionId: 'usage-10d',
    usage: { inputTokens: 1000, outputTokens: 0 },
  });

  const beforeToday = adapter.cards.length;
  await adapter.receive({ text: '/usage' });
  await flushAsync();
  const todayCard = adapter.cards[beforeToday];
  assert.ok(todayCard, '/usage must send a card');
  assert.equal(todayCard.title, '');
  assert.ok(todayCard.markdown.includes('**Token 用量 · 今日**'));
  assert.ok(todayCard.markdown.includes('总 Tokens：**1.7K**'));
  assert.equal(todayCard.opts?.buttons?.length, 3);
  assert.deepEqual(
    todayCard.opts?.buttons?.map((button) => button.replyText),
    ['/usage today', '/usage 7d', '/usage 30d'],
  );

  const before7d = adapter.cards.length;
  await adapter.receive({ text: '/用量 7d' });
  await flushAsync();
  const weekCard = adapter.cards[before7d];
  assert.ok(weekCard, '/用量 7d must send a card');
  assert.ok(weekCard.markdown.includes('**Token 用量 · 近 7 天**'));
  assert.ok(weekCard.markdown.includes('总 Tokens：**2.5K**'));

  const beforeAction = adapter.cards.length;
  const actionResult = await adapter.emitCardAction({
    channel: 'feishu',
    openId: 'ou_owner',
    chatId: 'chat_p2p',
    messageId: 'om_usage_card',
    value: { action: 'usage_range', range: '30d', replyText: '/usage 30d' },
  });
  assert.equal(actionResult?.toast?.type, 'success');
  const actionCard = adapter.cards[beforeAction];
  assert.ok(actionCard, 'range button callback must refresh the usage card');
  assert.ok(actionCard.markdown.includes('**Token 用量 · 近 30 天**'));

  const beforeInvalid = adapter.cards.length;
  await adapter.receive({ text: '/usage bogus' });
  await flushAsync();
  assert.equal(adapter.cards.length, beforeInvalid);
  assert.ok(adapter.texts.some((t) => t.text.includes('/usage [today|7d|30d|all]')));
  assert.equal(orchestrator.sendCalls.length, 0, 'usage commands must never reach the LLM');
  await manager.stop();
});

test('completion card usage footnote obeys the feishuCompletionFooter toggle', async () => {
  const { db, globalProject, manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  const commander = db.ensureCommanderSession(globalProject);
  assert.equal(db.getUsageAlertSettings().feishuCompletionFooter, false);

  const cardsBeforeOff = adapter.cards.length;
  await adapter.receive({ text: '你好' });
  await flushAsync();
  orchestrator.emitTurnFinished({
    session: {
      ...commander,
      usage: { inputTokens: 2200, cacheReadTokens: 7800, outputTokens: 2400, costUsd: null },
    },
    text: '完成一',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(
    () =>
      adapter.cards.length > cardsBeforeOff &&
      adapter.cards[adapter.cards.length - 1]?.markdown === '完成一',
  );
  const offCard = adapter.cards[adapter.cards.length - 1];
  assert.ok(offCard);
  assert.equal(offCard.markdown, '完成一');
  assert.equal(offCard.opts?.footnote, undefined, 'footer stays off by default');

  db.saveUsageAlertSettings({ feishuCompletionFooter: true });
  const cardsBeforeOn = adapter.cards.length;
  await adapter.receive({ text: '再来' });
  await flushAsync();
  orchestrator.emitTurnFinished({
    session: {
      ...commander,
      usage: { inputTokens: 4400, cacheReadTokens: 15600, outputTokens: 4800, costUsd: null },
    },
    text: '完成二',
    isError: false,
    replyChannel: { channel: 'feishu', chatId: 'chat_p2p' },
  });
  await waitFor(
    () =>
      adapter.cards.length > cardsBeforeOn &&
      adapter.cards[adapter.cards.length - 1]?.markdown === '完成二',
  );
  const onCard = adapter.cards[adapter.cards.length - 1];
  assert.ok(onCard);
  assert.equal(onCard.markdown, '完成二');
  assert.ok(onCard.opts?.footnote?.includes('本轮 12.4K tok'));
  assert.ok(onCard.opts?.footnote?.includes('缓存命中 78%'));
  await manager.stop();
});

test('onDailyBudgetExceeded notifies the owner when connected and skips safely otherwise', async () => {
  const { manager, orchestrator, adapter } = await setup();
  await bindOwner(adapter, manager);
  assert.equal(orchestrator.getDailyBudgetListenerCount(), 1);

  const cardsBefore = adapter.cards.length;
  orchestrator.emitDailyBudgetExceeded({
    dayLocal: '2026-12-16',
    todayTokens: 12345,
    dailyTokenLimit: 10000,
    sessionId: 'session-1',
    projectId: 'project-1',
  });
  await waitFor(() => adapter.cards.length > cardsBefore);
  const card = adapter.cards[cardsBefore];
  assert.ok(card, 'budget alert must send a card to the owner');
  assert.equal(card.chatId, 'chat_p2p');
  assert.equal(card.title, '每日 Token 预算提醒');
  assert.ok(card.markdown.includes('2026-12-16'));
  assert.ok(card.markdown.includes('12.3K'));
  assert.ok(card.markdown.includes('10K'));
  assert.ok(card.markdown.includes('/usage'));
  assert.ok(card.markdown.includes('用量统计'));

  // Disabled / disconnected: safe skip, no throw and no card.
  await manager.updateFeishuConfig({ enabled: false });
  const cardsAfterDisable = adapter.cards.length;
  orchestrator.emitDailyBudgetExceeded({
    dayLocal: '2026-12-16',
    todayTokens: 13000,
    dailyTokenLimit: 10000,
    sessionId: 'session-1',
    projectId: 'project-1',
  });
  await flushAsync();
  assert.equal(adapter.cards.length, cardsAfterDisable);

  // Connected but no bound owner: safe skip (notifyOwner returns 409).
  const unbound = await setup();
  const cardsBeforeUnbound = unbound.adapter.cards.length;
  unbound.orchestrator.emitDailyBudgetExceeded({
    dayLocal: '2026-12-16',
    todayTokens: 13000,
    dailyTokenLimit: 10000,
    sessionId: 'session-2',
    projectId: 'project-2',
  });
  await flushAsync();
  assert.equal(unbound.adapter.cards.length, cardsBeforeUnbound);

  // stop() unsubscribes to avoid listener leaks.
  await unbound.manager.stop();
  assert.equal(unbound.orchestrator.getDailyBudgetListenerCount(), 0);
  await manager.stop();
  assert.equal(orchestrator.getDailyBudgetListenerCount(), 0);
});

test('feishu config seals appSecret and asrApiKey per-field at rest and keeps plaintext in memory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-feishu-vault-'));
  const prevVault = getCredentialVault();
  const vault = createSecretVault({ dataDir: dir });
  setCredentialVault(vault);
  try {
    const appSecret = 'cli_secret_value_abc_123456';
    const asrApiKey = 'asr_key_value_xyz_987654';
    const seenAdapterSecrets: Array<{ appSecret: string; asrApiKey?: string }> = [];

    const db = new SuperAgentDb(path.join(dir, 'super-agent.db'));
    const manager = new ChannelManager({
      db,
      orchestrator: new FakeOrchestrator() as unknown as Orchestrator,
      broadcast: () => {},
      createFeishuAdapter: (opts) => {
        seenAdapterSecrets.push({ appSecret: opts.appSecret, asrApiKey: opts.asrApiKey });
        return new FakeAdapter();
      },
    });

    await manager.updateFeishuConfig({
      enabled: true,
      appId: 'cli_vault_app',
      appSecret,
      asrProvider: 'openai',
      asrApiKey,
    });

    // Runtime adapter receives decrypted plaintext values.
    assert.deepEqual(seenAdapterSecrets.at(-1), { appSecret, asrApiKey });

    // Stored JSON keeps structure and seals only appSecret / asrApiKey.
    const stored = JSON.parse(db.getSetting(FEISHU_CONFIG_KEY)) as Record<string, unknown>;
    assert.equal(stored.appId, 'cli_vault_app');
    assert.equal(stored.enabled, true);
    assert.ok(String(stored.appSecret).startsWith('enc:v1:'));
    assert.ok(String(stored.asrApiKey).startsWith('enc:v1:'));
    assert.ok(!String(stored.appSecret).includes(appSecret));
    assert.ok(!String(stored.asrApiKey).includes(asrApiKey));
    assert.deepEqual(collectDecryptedFeishuSecrets(db.getRawDb()), [appSecret, asrApiKey]);

    // Reloaded ChannelManager decrypts back to plaintext in memory.
    const seenAfterReload: Array<{ appSecret: string; asrApiKey?: string }> = [];
    const reloaded = new ChannelManager({
      db,
      orchestrator: new FakeOrchestrator() as unknown as Orchestrator,
      broadcast: () => {},
      createFeishuAdapter: (opts) => {
        seenAfterReload.push({ appSecret: opts.appSecret, asrApiKey: opts.asrApiKey });
        return new FakeAdapter();
      },
    });
    await reloaded.startEnabled();
    assert.deepEqual(seenAfterReload.at(-1), { appSecret, asrApiKey });

    // Idempotent migration helper returns 0 when already sealed.
    assert.equal(encryptStoredFeishuConfig(db.getRawDb()), 0);

    // Malformed JSON is skipped safely without throwing.
    db.setSetting(FEISHU_CONFIG_KEY, '{broken');
    assert.equal(encryptStoredFeishuConfig(db.getRawDb()), 0);

    await reloaded.stop();
    await manager.stop();
    db.close();
  } finally {
    setCredentialVault(prevVault);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows when SQLite WAL handles linger briefly.
    }
  }
});
