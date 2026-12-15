import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import type { ChannelConnectionState, ImageAttachment } from '@super-agent/protocol';
import type {
  ChannelMessageHandler,
  ChannelRuntimeState,
  ChannelSendResult,
  ChannelStateChangeHandler,
  IMChannelAdapter,
  IncomingChannelMessage,
  MarkdownCardOptions,
} from './types.ts';

export const FEISHU_CARD_MAX_LEN = 3600;
export const FEISHU_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const FEISHU_DEDUP_MAX = 500;
export const FEISHU_DEDUP_TTL_MS = 10 * 60 * 1000;

export interface FeishuMessageCreatePayload {
  params: { receive_id_type: 'chat_id' | 'open_id' };
  data: {
    receive_id: string;
    msg_type: string;
    content: string;
    uuid?: string;
  };
}

export interface FeishuMessagePatchPayload {
  path: { message_id: string };
  data: { content: string };
}

export interface FeishuMessageCreateResponse {
  code?: number;
  msg?: string;
  message_id?: string;
  data?: { message_id?: string };
}

export interface FeishuMessagePatchResponse {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

export interface FeishuResourceResponseLike {
  writeFile?: (filePath: string) => Promise<unknown>;
  getReadableStream?: () => AsyncIterable<Buffer | Uint8Array | string> | NodeJS.ReadableStream;
  headers?: Record<string, unknown>;
}

export interface FeishuSdkClientLike {
  im: {
    message: {
      create: (payload: FeishuMessageCreatePayload) => Promise<FeishuMessageCreateResponse>;
      patch: (payload: FeishuMessagePatchPayload) => Promise<FeishuMessagePatchResponse>;
    };
    messageResource: {
      get: (payload: {
        path: { message_id: string; file_key: string };
        params: { type: string };
      }) => Promise<FeishuResourceResponseLike>;
    };
  };
}

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: FeishuEventDispatcherLike }): Promise<void> | void;
  close?(params?: { force?: boolean }): void | Promise<void>;
  stop?(): void | Promise<void>;
  getConnectionStatus?(): { state?: string } | undefined;
}

export interface FeishuEventDispatcherLike {
  register(handles: Record<string, (data: unknown) => unknown>): unknown;
}

export interface FeishuSdkClients {
  client: FeishuSdkClientLike;
  wsClient: FeishuWsClientLike;
  eventDispatcher?: FeishuEventDispatcherLike;
}

interface ResolvedFeishuClients {
  client: FeishuSdkClientLike;
  wsClient: FeishuWsClientLike;
  eventDispatcher: FeishuEventDispatcherLike;
}

export interface FeishuChannelAdapterOptions {
  appId: string;
  appSecret: string;
  uploadsDir: string;
  onLog?: (message: string, ...args: unknown[]) => void;
  createSdkClients?: (config: { appId: string; appSecret: string }) => FeishuSdkClients;
}

interface FeishuReceiveEventData {
  sender?: {
    sender_id?: { open_id?: string; union_id?: string; user_id?: string };
  };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    create_time?: string;
  };
}

/* ============================================================
   PARSING HELPERS
   ============================================================ */

/** Parse a Feishu `text` message and strip `<at>` / `@_user_N` mention placeholders. */
export function parseFeishuTextContent(content: string): string {
  if (!content) return '';
  let raw = content;
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    if (parsed && typeof parsed.text === 'string') raw = parsed.text;
  } catch {
    // Be forgiving: treat non-JSON content as plain text.
  }
  return raw
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '')
    .replace(/<at\b[^>]*\/>/gi, '')
    .replace(/@_user_\d+/g, '')
    .trim();
}

export function parseFeishuImageKey(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as { image_key?: unknown };
    return typeof parsed?.image_key === 'string' && parsed.image_key ? parsed.image_key : null;
  } catch {
    return null;
  }
}

interface FeishuPostElement {
  tag?: string;
  text?: string;
  user_name?: string;
  image_key?: string;
}

interface FeishuPostBody {
  title?: string;
  content?: FeishuPostElement[][];
}

/** Best-effort extraction of plain text paragraphs and image keys from a `post` message. */
export function parseFeishuPostContent(content: string): { text: string; imageKeys: string[] } {
  const imageKeys: string[] = [];
  const lines: string[] = [];
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(content) as unknown;
    if (!raw || typeof raw !== 'object') return { text: '', imageKeys };
    parsed = raw as Record<string, unknown>;
  } catch {
    return { text: '', imageKeys };
  }

  let post: FeishuPostBody = parsed as FeishuPostBody;
  if (!Array.isArray(post.content)) {
    if (parsed.zh_cn && typeof parsed.zh_cn === 'object') {
      post = parsed.zh_cn as FeishuPostBody;
    } else {
      const localeKey = Object.keys(parsed).find((key) => {
        const candidate = parsed[key] as FeishuPostBody | null;
        return candidate && typeof candidate === 'object' && Array.isArray(candidate.content);
      });
      if (localeKey) post = parsed[localeKey] as FeishuPostBody;
    }
  }

  if (typeof post.title === 'string' && post.title.trim()) lines.push(post.title.trim());

  const paragraphs = Array.isArray(post.content) ? post.content : [];
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;
    const segments: string[] = [];
    for (const element of paragraph) {
      if (!element || typeof element !== 'object') continue;
      if (element.tag === 'img') {
        if (typeof element.image_key === 'string' && element.image_key) {
          imageKeys.push(element.image_key);
        }
        continue;
      }
      if (element.tag === 'at') {
        if (typeof element.user_name === 'string' && element.user_name) {
          segments.push(`@${element.user_name}`);
        }
        continue;
      }
      if (typeof element.text === 'string') segments.push(element.text);
    }
    const line = segments.join('').replace(/@_user_\d+/g, '').trim();
    if (line) lines.push(line);
  }

  return { text: lines.join('\n').trim(), imageKeys };
}

/* ============================================================
   CARD BUILDING & CHUNKING
   ============================================================ */

/** Feishu Card JSON schema version used for every outbound interactive card. */
export const FEISHU_CARD_SCHEMA = '2.0';
export const FEISHU_CARD_BODY_PADDING = '12px 14px 12px 14px';
/** Only alert / error templates get a colored header; plain replies stay clean. */
export const FEISHU_ALERT_HEADER_TEMPLATES = ['orange', 'yellow', 'red'] as const;

export interface FeishuCardBuildOptions {
  /**
   * Force the header on (`true`) or off (`false`). When omitted, the header is
   * only rendered for alert / error templates (orange / yellow / red).
   */
  header?: boolean;
}

export function shouldRenderFeishuCardHeader(template?: string): boolean {
  const normalized = typeof template === 'string' ? template.trim().toLowerCase() : '';
  if (!normalized) return false;
  return (FEISHU_ALERT_HEADER_TEMPLATES as readonly string[]).includes(normalized);
}

/**
 * Build a Feishu Card JSON 2.0 payload (`schema: "2.0"`).
 *
 * Card 2.0 renders standard Markdown natively — `###` headings, inline `code`,
 * fenced code blocks, lists, dividers and tables — so the Markdown is passed
 * through untouched (only an empty-content guard is applied).
 *
 * Plain conversation replies and the "thinking…" placeholder carry no `header`
 * (no heavy colored title bar); only alert (`orange` / `yellow`) and error
 * (`red`) cards, or an explicitly requested header, get one.
 *
 * The placeholder card and the final `im.message.patch` card MUST both be
 * `schema: "2.0"`, otherwise Feishu rejects the patch as a cross-version edit.
 */
export function buildFeishuMarkdownCard(
  title: string,
  markdown: string,
  template?: string,
  options: FeishuCardBuildOptions = {},
): Record<string, unknown> {
  const content = typeof markdown === 'string' && markdown.trim() ? markdown : '（无内容）';
  const withHeader =
    typeof options.header === 'boolean' ? options.header : shouldRenderFeishuCardHeader(template);

  const card: Record<string, unknown> = {
    schema: FEISHU_CARD_SCHEMA,
    config: { update_multi: true, width_mode: 'fill' },
    body: {
      direction: 'vertical',
      padding: FEISHU_CARD_BODY_PADDING,
      elements: [{ tag: 'markdown', content }],
    },
  };

  if (withHeader) {
    const headerTitle = typeof title === 'string' && title.trim() ? title : '系统通知';
    card.header = {
      title: { tag: 'plain_text', content: headerTitle },
      template: typeof template === 'string' && template.trim() ? template : 'blue',
    };
  }

  return card;
}

/**
 * Split over-long Markdown into Feishu-card-sized chunks along line boundaries,
 * closing and re-opening fenced code blocks so no chunk has an unbalanced fence.
 */
export function chunkMarkdownForFeishu(markdown: string, maxLen = FEISHU_CARD_MAX_LEN): string[] {
  const limit = Math.max(32, Math.floor(maxLen));
  if (!markdown) return [''];
  if (markdown.length <= limit) return [markdown];

  const lines = markdown.split('\n');
  const chunks: string[] = [];
  let buf = '';
  let fence: string | null = null;

  const fenceMarker = (openLine: string): string => openLine.slice(0, 3);

  const flush = (): void => {
    if (!buf) return;
    const suffix = fence ? `\n${fenceMarker(fence)}` : '';
    chunks.push(buf + suffix);
    buf = fence ? fence : '';
  };

  const appendText = (text: string, reserve: number): void => {
    let rest = text;
    while (rest.length > 0) {
      const sep = buf ? '\n' : '';
      const avail = limit - buf.length - sep.length - reserve;
      if (rest.length <= avail) {
        buf += sep + rest;
        return;
      }
      if (avail <= 0 || (buf && avail < 32 && buf !== fence)) {
        flush();
        continue;
      }
      const take = Math.max(1, Math.min(avail, rest.length));
      buf += sep + rest.slice(0, take);
      rest = rest.slice(take);
      if (rest.length > 0) flush();
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    const isClosing =
      !!fence && !!fenceMatch && fenceMatch[1].startsWith(fenceMarker(fence)) && fenceMatch[2].trim() === '';
    const isOpening = !fence && !!fenceMatch;

    if (isOpening) {
      // Opening fence: after this line the fence is open, so reserve its closing marker.
      appendText(line, 4);
      fence = trimmed;
      continue;
    }
    if (isClosing) {
      appendText(line, 0);
      fence = null;
      continue;
    }
    appendText(line, fence ? fenceMarker(fence).length + 1 : 0);
  }

  if (buf) chunks.push(buf);
  return chunks;
}

function readHeader(headers: Record<string, unknown> | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : null;
    return value == null ? null : String(value);
  }
  return null;
}

/* ============================================================
   FEISHU CHANNEL ADAPTER
   ============================================================ */

export class FeishuChannelAdapter implements IMChannelAdapter {
  readonly id = 'feishu';

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly uploadsDir: string;
  private readonly log: (message: string, ...args: unknown[]) => void;
  private readonly createSdkClients: (config: { appId: string; appSecret: string }) => FeishuSdkClients;

  private client: FeishuSdkClientLike | null = null;
  private wsClient: FeishuWsClientLike | null = null;
  private dispatcher: FeishuEventDispatcherLike | null = null;

  private runtimeState: ChannelRuntimeState = {
    state: 'disconnected',
    lastError: null,
    connectedAt: null,
  };

  private readonly messageHandlers = new Set<ChannelMessageHandler>();
  private readonly stateHandlers = new Set<ChannelStateChangeHandler>();
  private readonly seenMessages = new Map<string, number>();
  private dedupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: FeishuChannelAdapterOptions) {
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
    this.uploadsDir = opts.uploadsDir;
    this.log = opts.onLog ?? (() => {});
    this.createSdkClients =
      opts.createSdkClients ?? (() => this.defaultCreateSdkClients());
  }

  /* ---------- IMChannelAdapter: lifecycle ---------- */

  async start(): Promise<void> {
    if (this.runtimeState.state === 'connecting' || this.runtimeState.state === 'connected') {
      return;
    }

    this.closeExistingWs();
    this.setState('connecting', null, null);

    try {
      const { wsClient, eventDispatcher } = this.ensureClients();
      eventDispatcher.register({
        'im.message.receive_v1': (data: unknown) => {
          try {
            this.handleIncomingEvent(data);
          } catch (err) {
            this.log('feishu receive event handler failed', err);
          }
          return Promise.resolve();
        },
      });

      this.startDedupSweeper();
      await wsClient.start({ eventDispatcher });

      if (this.getRuntimeState().state === 'connecting') {
        const statusFn = wsClient.getConnectionStatus;
        if (typeof statusFn !== 'function') {
          this.markConnected();
        } else {
          const status = statusFn.call(wsClient);
          if (status?.state === 'connected') {
            this.markConnected();
          } else if (status?.state === 'failed') {
            this.markError(new Error('Feishu WebSocket connection failed'));
          }
        }
      }
    } catch (err) {
      this.stopDedupSweeper();
      this.markError(err);
    }
  }

  async stop(): Promise<void> {
    const ws = this.wsClient;
    this.wsClient = null;
    this.dispatcher = null;
    this.stopDedupSweeper();
    this.seenMessages.clear();

    if (ws) {
      try {
        const result =
          typeof ws.close === 'function'
            ? ws.close({ force: true })
            : typeof ws.stop === 'function'
              ? ws.stop()
              : undefined;
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          await result;
        }
      } catch (err) {
        this.log('feishu ws client close failed', err);
      }
    }

    this.setState('disconnected', null, null);
  }

  getRuntimeState(): ChannelRuntimeState {
    return { ...this.runtimeState };
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.messageHandlers.add(handler);
  }

  onStateChange(handler: ChannelStateChangeHandler): void {
    this.stateHandlers.add(handler);
  }

  /* ---------- IMChannelAdapter: outbound ---------- */

  async sendMarkdownCard(
    chatId: string,
    title: string,
    markdown: string,
    opts: MarkdownCardOptions = {},
  ): Promise<ChannelSendResult> {
    const chunks = chunkMarkdownForFeishu(markdown, opts.maxLen ?? FEISHU_CARD_MAX_LEN);
    let first: ChannelSendResult | null = null;
    for (const chunk of chunks) {
      const sent = await this.createCardMessage(chatId, title, chunk, opts.template);
      if (!first) first = sent;
    }
    return first ?? { messageId: '' };
  }

  async updateMarkdownCard(
    messageId: string,
    title: string,
    markdown: string,
    opts: MarkdownCardOptions = {},
  ): Promise<ChannelSendResult> {
    const chunks = chunkMarkdownForFeishu(markdown, opts.maxLen ?? FEISHU_CARD_MAX_LEN);
    const firstChunk = chunks[0] ?? '';
    const rest = chunks.slice(1);
    const chatId = opts.chatId;
    const card = buildFeishuMarkdownCard(title, firstChunk, opts.template);

    let patched = false;
    try {
      const client = this.ensureClient();
      const res = await client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`Feishu patch message failed: ${res.msg ?? res.code}`);
      }
      patched = true;
    } catch (err) {
      this.log('feishu patch message failed, falling back to a new card', err);
      patched = false;
    }

    if (!patched) {
      if (!chatId) {
        throw new Error('Cannot resend updated Feishu card: chatId is required');
      }
      return this.sendMarkdownCard(chatId, title, markdown, opts);
    }

    if (rest.length > 0) {
      if (!chatId) {
        throw new Error('Cannot append Feishu card chunks: chatId is required');
      }
      for (const chunk of rest) {
        await this.createCardMessage(chatId, title, chunk, opts.template);
      }
    }

    return { messageId };
  }

  async sendText(chatId: string, text: string): Promise<ChannelSendResult> {
    const client = this.ensureClient();
    const res = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(`Feishu create message failed: ${res.msg ?? res.code}`);
    }
    const messageId = res?.data?.message_id ?? res?.message_id ?? '';
    if (!messageId) throw new Error('Feishu create message returned no message_id');
    return { messageId };
  }

  /* ---------- internals ---------- */

  private defaultCreateSdkClients(): FeishuSdkClients {
    const eventDispatcher = new Lark.EventDispatcher({});
    const client = new Lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      appType: Lark.AppType.SelfBuild,
      domain: Lark.Domain.Feishu,
    });
    const wsClient = new Lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: Lark.Domain.Feishu,
      loggerLevel: Lark.LoggerLevel.error,
      onReady: () => {
        if (this.runtimeState.state === 'connecting') this.markConnected();
      },
      onError: (err: unknown) => {
        if (this.runtimeState.state !== 'disconnected') this.markError(err);
      },
    });
    return {
      client: client as unknown as FeishuSdkClientLike,
      wsClient: wsClient as unknown as FeishuWsClientLike,
      eventDispatcher: eventDispatcher as unknown as FeishuEventDispatcherLike,
    };
  }

  private ensureClients(): ResolvedFeishuClients {
    if (this.client && this.wsClient && this.dispatcher) {
      return {
        client: this.client,
        wsClient: this.wsClient,
        eventDispatcher: this.dispatcher,
      };
    }
    const created = this.createSdkClients({ appId: this.appId, appSecret: this.appSecret });
    this.client = created.client;
    this.wsClient = created.wsClient;
    this.dispatcher =
      created.eventDispatcher ??
      (new Lark.EventDispatcher({}) as unknown as FeishuEventDispatcherLike);
    return {
      client: this.client,
      wsClient: this.wsClient,
      eventDispatcher: this.dispatcher,
    };
  }

  private ensureClient(): FeishuSdkClientLike {
    if (!this.client) this.ensureClients();
    return this.client!;
  }

  private closeExistingWs(): void {
    const ws = this.wsClient;
    if (!ws) return;
    this.wsClient = null;
    this.dispatcher = null;
    try {
      if (typeof ws.close === 'function') {
        void ws.close({ force: true });
      } else if (typeof ws.stop === 'function') {
        void ws.stop();
      }
    } catch (err) {
      this.log('feishu ws client close failed', err);
    }
  }

  private async createCardMessage(
    chatId: string,
    title: string,
    markdown: string,
    template?: string,
  ): Promise<ChannelSendResult> {
    const client = this.ensureClient();
    const card = buildFeishuMarkdownCard(title, markdown, template);
    const res = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(`Feishu create message failed: ${res.msg ?? res.code}`);
    }
    const messageId = res?.data?.message_id ?? res?.message_id ?? '';
    if (!messageId) throw new Error('Feishu create message returned no message_id');
    return { messageId };
  }

  private setState(
    state: ChannelConnectionState,
    lastError: string | null,
    connectedAt: string | null,
  ): void {
    this.runtimeState = { state, lastError, connectedAt };
    const snapshot = { ...this.runtimeState };
    for (const handler of [...this.stateHandlers]) {
      try {
        handler(snapshot);
      } catch (err) {
        this.log('feishu state handler failed', err);
      }
    }
  }

  private markConnected(): void {
    if (this.runtimeState.state !== 'connecting') return;
    this.setState('connected', null, new Date().toISOString());
  }

  private markError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.setState('error', message || 'Unknown Feishu error', null);
  }

  private startDedupSweeper(): void {
    if (this.dedupTimer) return;
    this.dedupTimer = setInterval(() => this.pruneSeen(Date.now()), 60_000);
    this.dedupTimer.unref?.();
  }

  private stopDedupSweeper(): void {
    if (this.dedupTimer) {
      clearInterval(this.dedupTimer);
      this.dedupTimer = null;
    }
  }

  private pruneSeen(now: number): void {
    for (const [id, seenAt] of this.seenMessages) {
      if (now - seenAt <= FEISHU_DEDUP_TTL_MS) break;
      this.seenMessages.delete(id);
    }
  }

  private isDuplicateMessage(messageId: string): boolean {
    const now = Date.now();
    this.pruneSeen(now);
    const seenAt = this.seenMessages.get(messageId);
    if (seenAt !== undefined && now - seenAt <= FEISHU_DEDUP_TTL_MS) return true;

    this.seenMessages.delete(messageId);
    this.seenMessages.set(messageId, now);
    while (this.seenMessages.size > FEISHU_DEDUP_MAX) {
      const oldest = this.seenMessages.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seenMessages.delete(oldest);
    }
    return false;
  }

  private handleIncomingEvent(raw: unknown): void {
    const data = raw as FeishuReceiveEventData | null | undefined;
    const message = data?.message;
    if (!data || !message || typeof message !== 'object') return;
    const messageId = typeof message.message_id === 'string' ? message.message_id : '';
    if (!messageId) return;
    if (this.isDuplicateMessage(messageId)) return;

    // Fire-and-forget: never await business work inside the event callback so
    // Feishu's 3-second ACK deadline is comfortably met.
    void this.processIncomingEvent(data, messageId).catch((err) => {
      this.log('feishu message processing failed', err);
    });
  }

  private async processIncomingEvent(
    data: FeishuReceiveEventData,
    messageId: string,
  ): Promise<void> {
    const message = data.message!;
    const messageType = typeof message.message_type === 'string' ? message.message_type : '';
    const content = typeof message.content === 'string' ? message.content : '';
    let text = '';
    const attachments: ImageAttachment[] = [];

    if (messageType === 'text') {
      text = parseFeishuTextContent(content);
    } else if (messageType === 'image') {
      const imageKey = parseFeishuImageKey(content);
      if (imageKey) {
        const attachment = await this.downloadImage(messageId, imageKey);
        if (attachment) attachments.push(attachment);
      }
    } else if (messageType === 'post') {
      const post = parseFeishuPostContent(content);
      text = post.text;
      for (const imageKey of post.imageKeys) {
        const attachment = await this.downloadImage(messageId, imageKey);
        if (attachment) attachments.push(attachment);
      }
    } else {
      return;
    }

    text = text.trim();
    if (!text && attachments.length === 0) return;

    const incoming: IncomingChannelMessage = {
      channel: 'feishu',
      messageId,
      chatId: typeof message.chat_id === 'string' ? message.chat_id : '',
      chatType: message.chat_type === 'group' ? 'group' : 'p2p',
      senderId:
        data.sender?.sender_id?.open_id ??
        data.sender?.sender_id?.user_id ??
        data.sender?.sender_id?.union_id ??
        '',
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      receivedAt: new Date().toISOString(),
    };

    for (const handler of [...this.messageHandlers]) {
      try {
        void Promise.resolve(handler(incoming)).catch((err) => {
          this.log('feishu message handler failed', err);
        });
      } catch (err) {
        this.log('feishu message handler failed', err);
      }
    }
  }

  private async downloadImage(messageId: string, imageKey: string): Promise<ImageAttachment | null> {
    try {
      const client = this.ensureClient();
      await fs.promises.mkdir(this.uploadsDir, { recursive: true });
      const resource = await client.im.messageResource.get({
        path: { message_id: messageId, file_key: imageKey },
        params: { type: 'image' },
      });

      const rawContentType = readHeader(resource?.headers, 'content-type');
      const contentType = rawContentType ? rawContentType.split(';')[0].trim() || 'image/png' : 'image/png';
      const declaredLength = Number(readHeader(resource?.headers, 'content-length') ?? '');
      if (Number.isFinite(declaredLength) && declaredLength > FEISHU_MAX_IMAGE_BYTES) {
        this.log('feishu image exceeds size limit', { messageId, imageKey, declaredLength });
        return null;
      }

      const fileName = `feishu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;
      const filePath = path.join(this.uploadsDir, fileName);

      if (typeof resource?.getReadableStream === 'function') {
        const stream = resource.getReadableStream();
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
          total += buf.length;
          if (total > FEISHU_MAX_IMAGE_BYTES) {
            this.log('feishu image exceeds size limit while streaming', { messageId, imageKey, total });
            return null;
          }
          chunks.push(buf);
        }
        await fs.promises.writeFile(filePath, Buffer.concat(chunks));
      } else if (typeof resource?.writeFile === 'function') {
        await resource.writeFile(filePath);
        const stat = await fs.promises.stat(filePath);
        if (stat.size > FEISHU_MAX_IMAGE_BYTES) {
          await fs.promises.unlink(filePath).catch(() => {});
          this.log('feishu image exceeds size limit', { messageId, imageKey, size: stat.size });
          return null;
        }
      } else {
        return null;
      }

      return {
        id: `feishu_${messageId}_${imageKey}`,
        name: fileName,
        mimeType: contentType,
        url: `/api/uploads/${encodeURIComponent(fileName)}`,
        filePath,
      };
    } catch (err) {
      this.log('feishu image download failed', err);
      return null;
    }
  }
}
