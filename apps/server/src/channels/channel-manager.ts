import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FeishuChannelConfigSchema,
  GLOBAL_PROJECT_ID,
  type ChannelConnectionState,
  type FeishuChannelConfig,
  type FeishuChannelPublicStatus,
  type FileAttachment,
  type ImageAttachment,
  type OperatorWarning,
  type ReplyChannel,
  type Session,
  type WsServerMessage,
} from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';
import type {
  Orchestrator,
  OrchestratorTurnDelta,
  OrchestratorTurnFinishedInfo,
  ProjectMetadataWithCommander,
} from '../orchestrator.js';
import { FeishuChannelAdapter, extractDecisionOptions } from './feishu-adapter.js';
import type {
  ChannelRuntimeState,
  IMCardActionEvent,
  IMCardActionResult,
  IMChannelAdapter,
  IMCardButton,
  IncomingChannelMessage,
} from './types.js';

export const FEISHU_CONFIG_KEY = 'channel_feishu_config';
export const PAIRING_CODE_TTL_MS = 15 * 60 * 1000;

const DEFAULT_CONFIG: FeishuChannelConfig = FeishuChannelConfigSchema.parse({});

const UNAUTHORIZED_TEXT =
  '未授权，请先在 Super Agent 设置 → 消息通道 获取配对码并发送 `/bind 配对码` 完成绑定';

const SEND_FILE_MARKER_RE = /\[\[send-file:([^\]]+)\]\]/g;
const MAX_OUTBOUND_FILE_MARKERS = 5;

export function extractOutboundFileMarkers(markdown: string): {
  cleanedMarkdown: string;
  filePaths: string[];
} {
  if (typeof markdown !== 'string' || !markdown) {
    return { cleanedMarkdown: markdown ?? '', filePaths: [] };
  }
  const filePaths: string[] = [];
  const seen = new Set<string>();
  const cleanedMarkdown = markdown
    .replace(SEND_FILE_MARKER_RE, (_match, rawPath: string) => {
      const filePath = rawPath.trim();
      if (filePath && !seen.has(filePath) && filePaths.length < MAX_OUTBOUND_FILE_MARKERS) {
        seen.add(filePath);
        filePaths.push(filePath);
      }
      return '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { cleanedMarkdown, filePaths };
}

function isPathWithinRoot(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  return candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep);
}

export interface FeishuAdapterFactoryOptions {
  appId: string;
  appSecret: string;
  uploadsDir: string;
}

export interface ChannelManagerOptions {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
  uploadsDir: string;
  broadcast: (msg: WsServerMessage) => void;
  createFeishuAdapter?: (opts: FeishuAdapterFactoryOptions) => IMChannelAdapter;
  streamThrottleMs?: number;
}

export interface FeishuConfigPatch {
  enabled?: boolean;
  appId?: string;
  appSecret?: string;
  notifyPatrolWarnings?: boolean;
}

interface PendingReply {
  messageId: string;
  chatId: string;
  titleBase: string;
}

interface StreamingReplyState {
  accumulatedText: string;
  lastSentText: string;
  refreshCount: number;
  timer: NodeJS.Timeout | null;
  /** Placeholder card this stream refreshes (bound to the executing turn's chat). */
  pending: PendingReply | null;
}

export class ChannelManager {
  private readonly db: SuperAgentDb;
  private readonly orchestrator: Orchestrator;
  private readonly uploadsDir: string;
  private readonly broadcast: (msg: WsServerMessage) => void;
  private readonly createFeishuAdapter: (opts: FeishuAdapterFactoryOptions) => IMChannelAdapter;
  private readonly streamThrottleMs: number;
  private readonly maxStreamRefreshes = 12;

  private cfg: FeishuChannelConfig;
  private adapter: IMChannelAdapter | null = null;
  private adapterCredentialsKey = '';
  private adapterState: ChannelRuntimeState = {
    state: 'disconnected',
    lastError: null,
    connectedAt: null,
  };

  private pairingCode: string | null = null;
  private pairingCodeExpiresAtMs: number | null = null;

  /** Feishu placeholder cards awaiting a reply, FIFO per target session. */
  private readonly pendingReplies = new Map<string, PendingReply[]>();
  /** Mirrors Operator patrol warnings (from the orchestrator hook) for `/status`. */
  private readonly activeWarnings = new Map<string, OperatorWarning>();
  private readonly streamingReplies = new Map<string, StreamingReplyState>();
  private readonly processedCardMessages = new Map<string, true>();

  private readonly unsubTurnFinished: () => void;
  private readonly unsubOperatorWarning: () => void;
  private readonly unsubTurnDelta: () => void;

  constructor(opts: ChannelManagerOptions) {
    this.db = opts.db;
    this.orchestrator = opts.orchestrator;
    this.uploadsDir = opts.uploadsDir;
    this.broadcast = opts.broadcast;
    this.createFeishuAdapter =
      opts.createFeishuAdapter ??
      ((adapterOpts) =>
        new FeishuChannelAdapter({
          appId: adapterOpts.appId,
          appSecret: adapterOpts.appSecret,
          uploadsDir: adapterOpts.uploadsDir,
        }));
    this.cfg = this.loadConfig();
    this.streamThrottleMs = opts.streamThrottleMs ?? 1200;

    this.unsubTurnFinished = this.orchestrator.onTurnFinished((info) => {
      this.handleTurnFinished(info);
    });
    this.unsubOperatorWarning = this.orchestrator.onOperatorWarning((info) => {
      this.handleOperatorWarning(info);
    });
    this.unsubTurnDelta = this.orchestrator.onTurnDelta((info) => {
      this.handleTurnDelta(info);
    });
  }

  /* ==================== CONFIG PERSISTENCE ==================== */

  private loadConfig(): FeishuChannelConfig {
    const raw = this.db.getSetting(FEISHU_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG, allowedOpenIds: [] };
    try {
      const parsed = JSON.parse(raw) as unknown;
      return FeishuChannelConfigSchema.parse(parsed ?? {});
    } catch {
      return { ...DEFAULT_CONFIG, allowedOpenIds: [] };
    }
  }

  private saveConfig(): void {
    this.db.setSetting(FEISHU_CONFIG_KEY, JSON.stringify(this.cfg));
  }

  /* ==================== PUBLIC STATUS ==================== */

  getFeishuStatus(): FeishuChannelPublicStatus {
    const enabled = this.cfg.enabled;
    const runtime = enabled && this.adapter ? this.adapter.getRuntimeState() : this.adapterState;
    let state: ChannelConnectionState;
    if (!enabled) {
      state = 'disabled';
    } else if (this.adapter) {
      state = runtime.state === 'disabled' ? 'disconnected' : runtime.state;
    } else {
      state = this.adapterState.state === 'disabled' ? 'disconnected' : this.adapterState.state;
    }
    const validCode = this.getValidPairingCode();
    const expiresAtMs = this.pairingCodeExpiresAtMs;
    return {
      channel: 'feishu',
      enabled,
      appId: this.cfg.appId,
      hasAppSecret: Boolean(this.cfg.appSecret),
      state,
      lastError: enabled ? runtime.lastError : null,
      connectedAt: enabled ? runtime.connectedAt : null,
      allowedOpenIds: [...this.cfg.allowedOpenIds],
      primaryChatId: this.cfg.primaryChatId,
      notifyPatrolWarnings: this.cfg.notifyPatrolWarnings,
      pairingCode: validCode,
      pairingCodeExpiresAt:
        validCode && expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    };
  }

  private broadcastStatus(): void {
    try {
      this.broadcast({ type: 'channel.status', feishu: this.getFeishuStatus() });
    } catch (err) {
      console.warn('[channel-manager] broadcast channel.status failed:', err);
    }
  }

  /* ==================== LIFECYCLE ==================== */

  async startEnabled(): Promise<void> {
    this.cfg = this.loadConfig();
    if (this.cfg.enabled) {
      await this.connectIfNeeded();
      this.ensurePairingCodeIfNeeded();
    } else {
      this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
    }
    this.broadcastStatus();
  }

  async stopAll(): Promise<void> {
    this.unsubTurnFinished();
    this.unsubOperatorWarning();
    this.unsubTurnDelta();
    this.clearStreamingTimers();
    this.processedCardMessages.clear();
    await this.stopAdapter();
    this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
  }

  async stop(): Promise<void> {
    await this.stopAll();
  }

  async dispose(): Promise<void> {
    await this.stopAll();
  }

  async updateFeishuConfig(patch: FeishuConfigPatch): Promise<FeishuChannelPublicStatus> {
    if (patch.enabled !== undefined) this.cfg.enabled = patch.enabled;
    if (patch.appId !== undefined) this.cfg.appId = patch.appId.trim();
    if (patch.appSecret !== undefined && patch.appSecret !== '') {
      this.cfg.appSecret = patch.appSecret;
    }
    if (patch.notifyPatrolWarnings !== undefined) {
      this.cfg.notifyPatrolWarnings = patch.notifyPatrolWarnings;
    }
    if (!this.cfg.enabled) {
      this.pairingCode = null;
      this.pairingCodeExpiresAtMs = null;
    }
    this.saveConfig();
    await this.connectIfNeeded();
    this.ensurePairingCodeIfNeeded();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  regeneratePairingCode(): FeishuChannelPublicStatus {
    this.generatePairingCode();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  unbindOpenId(openId: string): FeishuChannelPublicStatus {
    this.cfg.allowedOpenIds = this.cfg.allowedOpenIds.filter((id) => id !== openId);
    if (this.cfg.allowedOpenIds.length === 0 && this.cfg.enabled) {
      this.generatePairingCode();
    }
    this.saveConfig();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  private async connectIfNeeded(): Promise<void> {
    const cfg = this.cfg;
    if (!cfg.enabled) {
      await this.stopAdapter();
      this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
      return;
    }
    if (!cfg.appId.trim() || !cfg.appSecret) {
      await this.stopAdapter();
      this.adapterState = {
        state: 'error',
        lastError: '请填写飞书 App ID 与 App Secret',
        connectedAt: null,
      };
      return;
    }
    const credentialsKey = `${cfg.appId}\u0000${cfg.appSecret}`;
    if (this.adapter && this.adapterCredentialsKey === credentialsKey) {
      return;
    }
    await this.stopAdapter();

    const adapter = this.createFeishuAdapter({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      uploadsDir: this.uploadsDir,
    });
    this.adapter = adapter;
    this.adapterCredentialsKey = credentialsKey;
    this.adapterState = adapter.getRuntimeState();

    adapter.onMessage((message) => {
      if (this.adapter !== adapter) return;
      return this.handleIncomingMessage(message).catch((err) => {
        console.warn('[channel-manager] handle incoming message failed:', err);
      });
    });
    adapter.onStateChange((state) => {
      if (this.adapter !== adapter) return;
      this.adapterState = state;
      this.broadcastStatus();
    });
    if (adapter.onCardAction) {
      adapter.onCardAction((event) =>
        this.handleCardAction(event).catch((err) => {
          console.warn('[channel-manager] handle card action failed:', err);
          return { toast: { type: 'error' as const, content: '处理按钮回调失败' } };
        }),
      );
    }

    try {
      await adapter.start();
      if (this.adapter === adapter) {
        this.adapterState = adapter.getRuntimeState();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.adapterState = { state: 'error', lastError: message, connectedAt: null };
    }
  }

  private async stopAdapter(): Promise<void> {
    const adapter = this.adapter;
    this.adapter = null;
    this.adapterCredentialsKey = '';
    if (!adapter) return;
    try {
      await adapter.stop();
    } catch (err) {
      console.warn('[channel-manager] failed to stop Feishu adapter:', err);
    }
  }

  /* ==================== PAIRING CODE ==================== */

  private generatePairingCode(): void {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    this.pairingCode = code;
    this.pairingCodeExpiresAtMs = Date.now() + PAIRING_CODE_TTL_MS;
  }

  private getValidPairingCode(): string | null {
    if (!this.pairingCode || !this.pairingCodeExpiresAtMs) return null;
    if (Date.now() >= this.pairingCodeExpiresAtMs) {
      this.pairingCode = null;
      this.pairingCodeExpiresAtMs = null;
      return null;
    }
    return this.pairingCode;
  }

  private ensurePairingCodeIfNeeded(): void {
    if (!this.cfg.enabled) return;
    if (this.cfg.allowedOpenIds.length > 0) return;
    if (this.getValidPairingCode()) return;
    this.generatePairingCode();
  }

  /* ==================== INBOUND ROUTING ==================== */

  private async handleIncomingMessage(msg: IncomingChannelMessage): Promise<void> {
    const text = (msg.text ?? '').trim();

    // `/bind <code>` is allowed for not-yet-whitelisted users.
    const bindMatch = /^\/bind(?:\s+(\S+))?\s*$/.exec(text);
    if (bindMatch) {
      await this.handleBind(msg, bindMatch[1] ?? '');
      return;
    }

    // Hard whitelist gate: everything else never reaches the Orchestrator.
    if (!this.cfg.allowedOpenIds.includes(msg.senderId)) {
      await this.safeSendText(msg.chatId, UNAUTHORIZED_TEXT);
      return;
    }

    // Keep the owner's private chat id fresh for proactive pushes.
    if (msg.chatType === 'p2p' && this.cfg.primaryChatId !== msg.chatId) {
      this.cfg.primaryChatId = msg.chatId;
      this.saveConfig();
      this.broadcastStatus();
    }

    if (/^\/help(?:\s|$)/.test(text)) {
      await this.handleHelp(msg);
      return;
    }
    if (/^\/status(?:\s|$)/.test(text)) {
      await this.handleStatus(msg);
      return;
    }
    const stopMatch = /^\/stop(?:\s+(\S+))?\s*$/.exec(text);
    if (stopMatch) {
      await this.handleStop(msg, stopMatch[1] ?? '');
      return;
    }
    const pMatch = /^\/p(?:\s+([\s\S]+))?$/.exec(text);
    if (pMatch) {
      await this.handleProjectDispatch(msg, (pMatch[1] ?? '').trim());
      return;
    }

    await this.routeToPelican(msg);
  }

  private async handleBind(msg: IncomingChannelMessage, code: string): Promise<void> {
    const validCode = this.getValidPairingCode();
    if (!validCode || !code || code !== validCode) {
      await this.safeSendText(
        msg.chatId,
        '配对码无效或已过期，请在 Super Agent 设置 → 消息通道 重新获取配对码后再发送 `/bind 配对码`。',
      );
      return;
    }
    if (!this.cfg.allowedOpenIds.includes(msg.senderId)) {
      this.cfg.allowedOpenIds.push(msg.senderId);
    }
    if (msg.chatType === 'p2p') {
      this.cfg.primaryChatId = msg.chatId;
    }
    this.pairingCode = null;
    this.pairingCodeExpiresAtMs = null;
    this.saveConfig();
    this.broadcastStatus();
    await this.safeSendCard(
      msg.chatId,
      '飞书通道 · 绑定成功',
      `已绑定用户：\`${msg.senderId}\`\n\n现在可以直接发消息或截图与鹈鹕助理对话；发送 \`/help\` 查看全部快捷指令。`,
      'green',
    );
  }

  private async handleHelp(msg: IncomingChannelMessage): Promise<void> {
    const markdown = [
      '### 鹈鹕助理快捷指令',
      '- 直接发送消息或截图：与鹈鹕助理对话',
      '- `/status`：查看项目与活跃 Operator 状态',
      '- `/stop <op-id>`：停止指定 Operator',
      '- `/p <项目名或ID> <内容>`：向指定项目 Commander 派发消息',
    ].join('\n');
    await this.safeSendCard(msg.chatId, '鹈鹕助理 · 指令说明', markdown, 'blue');
  }

  private async handleStatus(msg: IncomingChannelMessage): Promise<void> {
    await this.safeSendCard(msg.chatId, '鹈鹕助理 · 系统状态', this.buildStatusMarkdown(), 'blue');
  }

  private async handleStop(msg: IncomingChannelMessage, opId: string): Promise<void> {
    if (!opId) {
      await this.safeSendText(msg.chatId, '用法：`/stop <op-id>`');
      return;
    }
    const session = this.db.getSession(opId);
    if (!session || session.role !== 'operator') {
      await this.safeSendText(msg.chatId, `未找到 Operator：\`${opId}\``);
      return;
    }
    const stopped = this.orchestrator.cancelSession(opId);
    this.activeWarnings.delete(opId);
    await this.safeSendText(
      msg.chatId,
      stopped ? `已停止 Operator \`${opId}\`` : `停止失败，未找到 Operator：\`${opId}\``,
    );
  }

  private async handleProjectDispatch(msg: IncomingChannelMessage, raw: string): Promise<void> {
    const projects = this.orchestrator
      .listProjectsMetadata()
      .filter((p) => p.id !== GLOBAL_PROJECT_ID);
    if (!raw) {
      await this.safeSendText(
        msg.chatId,
        `用法：\`/p <项目名或ID> <内容>\`\n可用项目：${this.formatProjectNames(projects)}`,
      );
      return;
    }
    const matched = this.matchProject(projects, raw);
    if (!matched) {
      await this.safeSendText(
        msg.chatId,
        `未匹配到项目。可用项目：${this.formatProjectNames(projects)}\n用法：\`/p <项目名或ID> <内容>\``,
      );
      return;
    }
    const files = msg.files ?? [];
    const hasImages = Boolean(msg.attachments && msg.attachments.length > 0);
    if (!matched.content && !hasImages && files.length === 0) {
      await this.safeSendText(msg.chatId, '请在项目名后附上要发送的内容，例如 `/p 项目名 修复登录问题`。');
      return;
    }
    const project = this.db.getProject(matched.meta.id);
    if (!project) {
      await this.safeSendText(msg.chatId, `项目不存在：\`${matched.meta.id}\``);
      return;
    }
    const commander = this.db.ensureCommanderSession(project);
    const content =
      matched.content ||
      (hasImages ? '用户发送了图片，请查看附件。' : '用户发送了文件，请查看附件。');
    await this.dispatchToSession(
      msg,
      commander,
      project.name,
      content,
      msg.attachments,
      files,
    );
  }

  private async routeToPelican(msg: IncomingChannelMessage): Promise<void> {
    let globalProject = this.db.getGlobalProject();
    if (!globalProject) {
      await this.safeSendText(msg.chatId, '鹈鹕助理尚未初始化，请先在 Super Agent 中完成初始化。');
      return;
    }
    const commander = this.db.ensureCommanderSession(globalProject);
    const files = msg.files ?? [];
    const hasImages = Boolean(msg.attachments && msg.attachments.length > 0);
    const content =
      (msg.text ?? '').trim() ||
      (hasImages ? '用户发送了图片，请查看附件。' : '') ||
      (files.length > 0 ? '用户发送了文件，请查看附件。' : '');
    if (!content) {
      await this.safeSendText(msg.chatId, '请发送文字内容、图片或文件。');
      return;
    }
    await this.dispatchToSession(msg, commander, '鹈鹕助理', content, msg.attachments, files);
  }

  private matchProject(
    projects: ProjectMetadataWithCommander[],
    raw: string,
  ): { meta: ProjectMetadataWithCommander; content: string } | null {
    const rawLower = raw.toLowerCase();
    let best: { meta: ProjectMetadataWithCommander; content: string; keyLength: number } | null = null;
    for (const meta of projects) {
      const keys = [meta.id, meta.name, ...(meta.aliases ?? [])].filter(
        (k): k is string => typeof k === 'string' && k.trim().length > 0,
      );
      for (const key of keys) {
        const keyLower = key.trim().toLowerCase();
        if (!rawLower.startsWith(keyLower)) continue;
        const boundary = raw.slice(keyLower.length, keyLower.length + 1);
        if (boundary && !/\s/.test(boundary)) continue;
        if (best && keyLower.length <= best.keyLength) continue;
        best = {
          meta,
          content: raw.slice(keyLower.length).trim(),
          keyLength: keyLower.length,
        };
      }
    }
    return best ? { meta: best.meta, content: best.content } : null;
  }

  private formatProjectNames(projects: ProjectMetadataWithCommander[]): string {
    if (projects.length === 0) return '（暂无项目）';
    return projects.map((p) => `${p.name}（${p.id}）`).join('、');
  }

  private buildStatusMarkdown(): string {
    const metadata = this.orchestrator.listProjectsMetadata();
    const lines: string[] = ['### 系统状态'];
    const sections: Array<{ id: string; name: string; meta: ProjectMetadataWithCommander | null }> = [];
    const globalProject = this.db.getProject(GLOBAL_PROJECT_ID);
    if (globalProject) {
      sections.push({
        id: GLOBAL_PROJECT_ID,
        name: globalProject.name || '鹈鹕助理',
        meta: null,
      });
    }
    for (const meta of metadata) {
      sections.push({ id: meta.id, name: meta.name, meta });
    }
    if (sections.length === 0) {
      lines.push('', '暂无项目');
      return lines.join('\n');
    }
    for (const section of sections) {
      const activeOperators = this.db
        .listProjectSessions(section.id)
        .filter(
          (s) =>
            s.role === 'operator' &&
            (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval'),
        );
      lines.push('', `**${section.name}**`);
      if (section.meta) {
        lines.push(`- Commander：${section.meta.commanderStatus}`);
      }
      if (activeOperators.length === 0) {
        lines.push('- 活跃 Operator：0');
      } else {
        lines.push(`- 活跃 Operator：${activeOperators.length}`);
        for (const op of activeOperators) {
          const warning = this.activeWarnings.get(op.id);
          lines.push(
            `  - \`${op.id}\` [${op.status}] ${op.title}${
              warning ? ` — 巡视预警：${warning.detail}` : ''
            }`,
          );
        }
      }
    }
    return lines.join('\n');
  }

  /* ==================== DISPATCH & REPLIES ==================== */

  private async dispatchToSession(
    msg: IncomingChannelMessage,
    target: Session,
    titleBase: string,
    text: string,
    attachments?: ImageAttachment[],
    files?: FileAttachment[],
  ): Promise<void> {
    const adapter = this.adapter;
    let pending: PendingReply | null = null;
    if (adapter) {
      try {
        const sent = await adapter.sendMarkdownCard(
          msg.chatId,
          `${titleBase} · 处理中`,
          '已收到，正在处理…',
          { template: 'blue' },
        );
        if (sent.messageId) {
          pending = { messageId: sent.messageId, chatId: msg.chatId, titleBase };
          const list = this.pendingReplies.get(target.id) ?? [];
          list.push(pending);
          this.pendingReplies.set(target.id, list);
        }
      } catch (err) {
        console.warn('[channel-manager] failed to send ack card:', err);
      }
    }

    try {
      await this.orchestrator.sendUserMessage(target.id, text, attachments, {
        mode: 'queue',
        source: 'user',
        // Source-routed: this exact turn may only reply to the Feishu chat the
        // message came from — never to a "last known" chat of the session.
        replyChannel: { channel: 'feishu', chatId: msg.chatId, messageId: msg.messageId },
        ...(files && files.length > 0 ? { files } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (pending && adapter) {
        const list = this.pendingReplies.get(target.id);
        if (list) {
          const idx = list.indexOf(pending);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.pendingReplies.delete(target.id);
        }
        try {
          await adapter.updateMarkdownCard(
            pending.messageId,
            `${titleBase} · 执行出错`,
            `发送失败：${message}`,
            { chatId: msg.chatId, template: 'red' },
          );
        } catch {
          await this.safeSendText(msg.chatId, `发送失败：${message}`);
        }
      } else {
        await this.safeSendText(msg.chatId, `发送失败：${message}`);
      }
    }
  }

  /**
   * Resolve the placeholder card bound to the executing turn's originating
   * Feishu chat. Returns null for local turns (never touch Feishu) and for
   * Feishu turns whose ack card is missing or belongs to another chat.
   */
  private findPendingReply(
    sessionId: string,
    replyChannel?: ReplyChannel,
  ): PendingReply | null {
    if (replyChannel?.channel !== 'feishu' || !replyChannel.chatId) return null;
    const queue = this.pendingReplies.get(sessionId);
    if (!queue) return null;
    return queue.find((p) => p.chatId === replyChannel.chatId) ?? null;
  }

  private handleTurnDelta(info: OrchestratorTurnDelta): void {
    const pending = this.findPendingReply(info.sessionId, info.replyChannel);
    if (!pending) return;
    const state = this.streamingReplies.get(info.sessionId) ?? {
      accumulatedText: '',
      lastSentText: '',
      refreshCount: 0,
      timer: null,
      pending: null,
    };
    state.accumulatedText = info.text ?? '';
    state.pending = pending;
    this.streamingReplies.set(info.sessionId, state);
    if (state.timer) return;

    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flushStreamingReply(info.sessionId);
    }, this.streamThrottleMs);
  }

  private async flushStreamingReply(sessionId: string): Promise<void> {
    const adapter = this.adapter;
    const state = this.streamingReplies.get(sessionId);
    const pending = state?.pending ?? null;
    if (
      !adapter ||
      !state ||
      !pending ||
      state.accumulatedText === state.lastSentText ||
      state.accumulatedText.length - state.lastSentText.length < 30
    ) {
      return;
    }
    if (state.refreshCount >= this.maxStreamRefreshes) return;
    try {
      await adapter.updateMarkdownCard(
        pending.messageId,
        `${pending.titleBase} · 生成中`,
        `${state.accumulatedText} ▍`,
        { chatId: pending.chatId },
      );
      state.lastSentText = state.accumulatedText;
      state.refreshCount += 1;
    } catch (err) {
      console.warn('[channel-manager] failed to update streaming reply:', err);
    }
  }

  private clearStreamingTimers(): void {
    for (const state of this.streamingReplies.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    this.streamingReplies.clear();
  }

  private handleTurnFinished(info: OrchestratorTurnFinishedInfo): void {
    void this.processTurnFinished(info).catch((err) => {
      console.warn('[channel-manager] process turn finished failed:', err);
    });
  }

  private buildDecisionButtons(markdown: string, session: Session): IMCardButton[] {
    return extractDecisionOptions(markdown).map((option) => ({
      key: option.key,
      label: option.label,
      replyText: option.replyText,
      primary: option.primary,
      value: {
        kind: 'decision',
        choice: option.key,
        replyText: option.replyText,
        sessionId: session.id,
        projectId: session.projectId,
      },
    }));
  }

  private async processTurnFinished(info: OrchestratorTurnFinishedInfo): Promise<void> {
    const { session, isError } = info;
    this.activeWarnings.delete(session.id);
    const streaming = this.streamingReplies.get(session.id);
    if (streaming?.timer) {
      clearTimeout(streaming.timer);
      streaming.timer = null;
    }
    this.streamingReplies.delete(session.id);
    const adapter = this.adapter;
    if (!adapter) return;

    // Source-routed outbound: only a turn whose inbound message arrived via
    // Feishu produces Feishu output, and only to that turn's own chat. Local
    // (desktop/web) turns and async wakes without a Feishu origin never push.
    const replyChatId =
      info.replyChannel?.channel === 'feishu' && info.replyChannel.chatId
        ? info.replyChannel.chatId
        : null;
    if (!replyChatId) return;

    const baseMarkdown =
      info.text?.trim() || (isError ? '处理失败（无详细错误信息）' : '（无回复内容）');
    const { cleanedMarkdown, filePaths } = extractOutboundFileMarkers(baseMarkdown);
    const markdown =
      cleanedMarkdown || (filePaths.length > 0 ? '（已发送文件）' : baseMarkdown);
    const template = isError ? 'red' : 'blue';

    // Match the placeholder card by the turn's own chat, not a blind FIFO shift,
    // so interleaved local/Feishu turns can never consume each other's card.
    const queue = this.pendingReplies.get(session.id);
    const pendingIdx = queue ? queue.findIndex((p) => p.chatId === replyChatId) : -1;
    const pending = pendingIdx >= 0 ? queue!.splice(pendingIdx, 1)[0]! : null;
    if (queue && queue.length === 0) this.pendingReplies.delete(session.id);

    let targetChatId: string | null = null;
    if (pending) {
      targetChatId = pending.chatId;
      try {
        await adapter.updateMarkdownCard(
          pending.messageId,
          `${pending.titleBase} · ${isError ? '执行出错' : '回复'}`,
          markdown,
          {
            chatId: pending.chatId,
            template,
            buttons: this.buildDecisionButtons(markdown, session),
          },
        );
      } catch (err) {
        console.warn('[channel-manager] failed to update reply card:', err);
        try {
          await adapter.sendMarkdownCard(
            pending.chatId,
            `${pending.titleBase} · ${isError ? '执行出错' : '回复'}`,
            markdown,
            { template, buttons: this.buildDecisionButtons(markdown, session) },
          );
        } catch (sendErr) {
          console.warn('[channel-manager] failed to resend reply card:', sendErr);
        }
      }
    } else {
      // Feishu-origin turn without a placeholder card (e.g. an async callback
      // wake whose original ask came from Feishu): send a fresh card to the
      // originating chat instead of the old unconditional primaryChatId mirror.
      targetChatId = replyChatId;
      const title =
        session.role === 'commander' && session.projectId === GLOBAL_PROJECT_ID
          ? '鹈鹕助理 · 项目进展汇报'
          : '鹈鹕助理 · 回复';
      try {
        await adapter.sendMarkdownCard(
          replyChatId,
          title,
          markdown,
          { template, buttons: this.buildDecisionButtons(markdown, session) },
        );
      } catch (err) {
        console.warn('[channel-manager] failed to push Feishu reply card:', err);
      }
    }

    const sendFile = adapter.sendFile ? adapter.sendFile.bind(adapter) : undefined;
    if (!targetChatId || filePaths.length === 0 || !sendFile) return;

    for (const filePath of filePaths) {
      const safePath = await this.resolveSafeOutboundFilePath(filePath, session);
      if (!safePath) continue;
      try {
        await sendFile(targetChatId, safePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[channel-manager] failed to send outbound file:', safePath, err);
        await this.safeSendText(
          targetChatId,
          `文件发送失败（${path.basename(safePath)}）：${message}`,
        );
      }
    }
  }

  private async resolveSafeOutboundFilePath(
    filePath: string,
    session: Session,
  ): Promise<string | null> {
    const resolved = path.resolve(filePath);
    const roots = [path.resolve(this.uploadsDir)];
    const project = this.db.getProject(session.projectId);
    if (project?.repoPath) roots.push(path.resolve(project.repoPath));

    if (!roots.some((root) => isPathWithinRoot(resolved, root))) {
      console.warn('[channel-manager] skipped outbound file outside allowed roots:', filePath);
      return null;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolved);
    } catch {
      console.warn('[channel-manager] skipped outbound file missing on disk:', filePath);
      return null;
    }
    if (!stat.isFile()) {
      console.warn('[channel-manager] skipped outbound file (not a regular file):', filePath);
      return null;
    }

    try {
      const real = await fs.promises.realpath(resolved);
      const realRoots = await Promise.all(
        roots.map(async (root) => {
          try {
            return await fs.promises.realpath(root);
          } catch {
            return root;
          }
        }),
      );
      if (!realRoots.some((root) => isPathWithinRoot(real, root))) {
        console.warn('[channel-manager] skipped outbound file whose symlink escapes allowed roots:', filePath);
        return null;
      }
      return real;
    } catch {
      console.warn('[channel-manager] skipped outbound file (unresolvable path):', filePath);
      return null;
    }
  }

  private handleOperatorWarning(info: { session: Session; warning: OperatorWarning }): void {
    const { session, warning } = info;
    this.activeWarnings.set(warning.sessionId, warning);

    const adapter = this.adapter;
    const primaryChatId = this.cfg.primaryChatId;
    if (!this.cfg.notifyPatrolWarnings || !primaryChatId || !adapter) return;
    if (adapter.getRuntimeState().state !== 'connected') return;

    const template = warning.action === 'ABORT_AND_REPORT' ? 'red' : 'orange';
    const markdown = [
      `**Operator**：${session.title}`,
      `**ID**：\`${session.id}\``,
      `**原因**：${warning.detail}`,
      `**处置**：${warning.action}`,
      '',
      `回复 \`/stop ${session.id}\` 可立即停止`,
    ].join('\n');
    void adapter
      .sendMarkdownCard(primaryChatId, `巡视预警 · ${session.title}`, markdown, { template })
      .catch((err) => {
        console.warn('[channel-manager] failed to send patrol warning card:', err);
      });
  }

  private async handleCardAction(
    event: IMCardActionEvent,
  ): Promise<IMCardActionResult | void> {
    if (!this.cfg.allowedOpenIds.includes(event.openId)) {
      return { toast: { type: 'warning', content: '未授权用户，请先配对绑定' } };
    }
    if (this.processedCardMessages.has(event.messageId)) {
      return { toast: { type: 'info', content: '该决策已提交，无需重复点击' } };
    }
    const value = event.value;
    const choice = value.choice;
    const replyText = value.replyText;
    const sessionId = value.sessionId;
    const projectId = value.projectId;
    if (value.kind !== 'decision' || typeof choice !== 'string' || !choice) {
      return { toast: { type: 'warning', content: '无效的决策按钮' } };
    }
    if (typeof replyText !== 'string' || !replyText) {
      return { toast: { type: 'warning', content: '决策内容缺失' } };
    }

    const target = this.resolveDecisionTarget(sessionId, projectId);
    if (!target) {
      return { toast: { type: 'error', content: '未找到目标会话，无法执行选择' } };
    }
    this.markCardProcessed(event.messageId);
    const message: IncomingChannelMessage = {
      channel: 'feishu',
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: 'p2p',
      senderId: event.openId,
      text: replyText,
      receivedAt: new Date().toISOString(),
    };
    const title =
      typeof projectId === 'string' && projectId
        ? (this.db.getProject(projectId)?.name || '鹈鹕助理')
        : '鹈鹕助理';
    await this.dispatchToSession(message, target, title, replyText);
    return { toast: { type: 'success', content: `已选择 ${choice}，正在执行…` } };
  }

  private resolveDecisionTarget(sessionId: unknown, projectId: unknown): Session | null {
    if (typeof sessionId === 'string' && sessionId) {
      const session = this.db.getSession(sessionId);
      if (session) return session;
    }
    const project =
      typeof projectId === 'string' && projectId
        ? this.db.getProject(projectId)
        : this.db.getGlobalProject();
    if (!project) return null;
    return this.db.ensureCommanderSession(project);
  }

  private markCardProcessed(messageId: string): void {
    this.processedCardMessages.delete(messageId);
    this.processedCardMessages.set(messageId, true);
    if (this.processedCardMessages.size > 200) {
      const oldest = this.processedCardMessages.keys().next().value;
      if (oldest !== undefined) this.processedCardMessages.delete(oldest);
    }
  }

  private async safeSendText(chatId: string, text: string): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    try {
      await adapter.sendText(chatId, text);
    } catch (err) {
      console.warn('[channel-manager] failed to send text:', err);
    }
  }

  private async safeSendCard(
    chatId: string,
    title: string,
    markdown: string,
    template: string,
  ): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    try {
      await adapter.sendMarkdownCard(chatId, title, markdown, { template });
    } catch (err) {
      console.warn('[channel-manager] failed to send card:', err);
    }
  }
}
