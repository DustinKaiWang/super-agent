import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';
import type {
  ChannelConnectionState,
  FileAttachment,
  ImageAttachment,
} from '@super-agent/protocol';
import {
  isFileTooLargeError,
  MAX_UPLOAD_FILE_BYTES,
  saveStreamedUpload,
} from '../uploads-store.js';
import type {
  ChannelCardActionHandler,
  ChannelMessageHandler,
  ChannelRuntimeState,
  ChannelSendResult,
  ChannelStateChangeHandler,
  IMChannelAdapter,
  IMCardActionResult,
  IMCardActionEvent,
  IMCardButton,
  IncomingChannelMessage,
  MarkdownCardOptions,
} from './types.ts';

export const FEISHU_CARD_MAX_LEN = 3600;
export const FEISHU_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const FEISHU_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_DEDUP_MAX = 500;
export const FEISHU_DEDUP_TTL_MS = 10 * 60 * 1000;
/** Upper bound of the in-memory `messageId -> markdown` LRU used for card callbacks. */
export const FEISHU_CARD_CACHE_MAX = 200;

export type FeishuUploadFileType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';

export function resolveFeishuFileType(fileName: string): FeishuUploadFileType {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.opus':
      return 'opus';
    case '.mp4':
      return 'mp4';
    case '.pdf':
      return 'pdf';
    case '.doc':
    case '.docx':
      return 'doc';
    case '.xls':
    case '.xlsx':
      return 'xls';
    case '.ppt':
    case '.pptx':
      return 'ppt';
    default:
      return 'stream';
  }
}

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

export interface FeishuFileCreatePayload {
  data: {
    file_type: FeishuUploadFileType;
    file_name: string;
    file: Readable | Buffer;
  };
}

export interface FeishuFileCreateResponse {
  code?: number;
  msg?: string;
  file_key?: string;
  data?: { file_key?: string };
}

export interface FeishuResourceResponseLike {
  writeFile?: (filePath: string) => Promise<unknown>;
  getReadableStream?: () => AsyncIterable<Buffer | Uint8Array | string> | NodeJS.ReadableStream;
  headers?: Record<string, unknown>;
  data?: Buffer | Uint8Array;
}

export type FeishuDownloadResource = FeishuResourceResponseLike | Buffer | Uint8Array;

export interface FeishuSdkClientLike {
  im: {
    message: {
      create: (payload: FeishuMessageCreatePayload) => Promise<FeishuMessageCreateResponse>;
      patch: (payload: FeishuMessagePatchPayload) => Promise<FeishuMessagePatchResponse>;
    };
    file: {
      create: (payload: FeishuFileCreatePayload) => Promise<FeishuFileCreateResponse>;
    };
    messageResource: {
      get: (payload: {
        path: { message_id: string; file_key: string };
        params: { type: string };
      }) => Promise<FeishuDownloadResource>;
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

interface FeishuCardActionEventData {
  operator?: { open_id?: string };
  open_message_id?: string;
  open_chat_id?: string;
  context?: { open_message_id?: string; open_chat_id?: string };
  action?: { value?: unknown };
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

export function parseFeishuFileContent(
  content: string,
): { fileKey: string; fileName: string } | null {
  try {
    const parsed = JSON.parse(content) as { file_key?: unknown; file_name?: unknown };
    if (typeof parsed?.file_key !== 'string' || !parsed.file_key) return null;
    const fileName =
      typeof parsed.file_name === 'string' && parsed.file_name.trim()
        ? parsed.file_name.trim()
        : 'feishu-file';
    return { fileKey: parsed.file_key, fileName };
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
  /** Action buttons rendered as a Card JSON 2.0 `column_set` row at the end of the body. */
  buttons?: IMCardButton[];
}

/* ============================================================
   DECISION OPTIONS (待决策 A/B/C)
   ============================================================ */

export interface FeishuDecisionOption {
  key: string;
  label: string;
  replyText: string;
  primary: boolean;
}

const FEISHU_DECISION_HEADING_RE = /待决策/;
const FEISHU_DECISION_STOP_RE = /^(?:#{1,6}\s|`{3,}|~{3,}|-{3,}\s*$)/;
const FEISHU_DECISION_LINE_RE =
  /^(?:[-*+]\s+)?\*{0,2}\s*([A-Za-z])\s*(?:\[\s*推荐\s*\]|（\s*推荐\s*）|\(\s*推荐\s*\)|【\s*推荐\s*】)?\s*\*{0,2}\s*(?:[.、:：)）]\s*|\s*$)/;

/**
 * Extract the `待决策` A/B/C options from a Markdown reply.
 *
 * Only lines below a `待决策` heading are parsed, so ordinary bullet lists in
 * the surrounding report never turn into buttons. Up to 4 unique keys are
 * returned; options marked `推荐` become `primary` with a `（推荐）` label.
 */
export function extractDecisionOptions(markdown: string): FeishuDecisionOption[] {
  if (typeof markdown !== 'string' || !markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((line) => FEISHU_DECISION_HEADING_RE.test(line));
  if (headingIdx < 0) return [];

  const options: FeishuDecisionOption[] = [];
  const seen = new Set<string>();
  for (let i = headingIdx + 1; i < lines.length && options.length < 4; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;
    if (FEISHU_DECISION_HEADING_RE.test(line)) break;
    if (FEISHU_DECISION_STOP_RE.test(line)) break;
    const match = line.match(FEISHU_DECISION_LINE_RE);
    if (!match) continue;
    const key = (match[1] ?? '').toUpperCase();
    if (!/^[A-D]$/.test(key) || seen.has(key)) continue;
    const primary = /推荐/.test(line);
    seen.add(key);
    options.push({
      key,
      label: primary ? `选 ${key}（推荐）` : `选 ${key}`,
      replyText: key.toLowerCase(),
      primary,
    });
  }
  return options;
}

/** Convert extracted decision options into Card JSON 2.0 callback buttons. */
export function buildFeishuDecisionButtons(markdown: string): IMCardButton[] {
  return extractDecisionOptions(markdown).map((option) => ({
    key: option.key,
    label: option.label,
    replyText: option.replyText,
    primary: option.primary,
    value: { action: 'decision', key: option.key, replyText: option.replyText },
  }));
}

/** Append the "already decided" marker used after a button click. */
function markDecisionSelected(markdown: string, key: string): string {
  if (markdown.includes('已选择')) return markdown;
  const option = extractDecisionOptions(markdown).find((item) => item.key === key);
  const suffix = option?.primary ? `${key}（推荐）` : key;
  return `${markdown}\n\n---\n已选择：**${suffix}**，其余选项已失效。`;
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

  const elements: Array<Record<string, unknown>> = [{ tag: 'markdown', content }];
  if (Array.isArray(options.buttons) && options.buttons.length > 0) {
    // Card JSON 2.0: buttons live inside a `column_set` row; the Card 1.0
    // `tag: "action"` container is deprecated and rejected by patch.
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: options.buttons.map((button) => ({
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: button.label },
            type: button.primary ? 'primary' : 'default',
            size: 'small',
            behaviors: [{ type: 'callback', value: { ...button.value } }],
          },
        ],
      })),
    });
  }

  const card: Record<string, unknown> = {
    schema: FEISHU_CARD_SCHEMA,
    config: { update_multi: true, width_mode: 'fill' },
    body: {
      direction: 'vertical',
      padding: FEISHU_CARD_BODY_PADDING,
      elements,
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

  /** LRU (`messageId -> markdown`) so card callbacks can rebuild an updated card. */
  private readonly cardMarkdownCache = new Map<string, string>();
  private cardActionHandler: ChannelCardActionHandler | null = null;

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
        // Interactive card button / form callback (long connection).
        'card.action.trigger': (data: unknown) => {
          return this.handleCardAction(data).catch((err) => {
            this.log('feishu card action handler failed', err);
            return { toast: { type: 'error', content: '处理失败，请稍后再试' } };
          });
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

  onCardAction(handler: ChannelCardActionHandler): void {
    this.cardActionHandler = handler;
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
      const sent = await this.createCardMessage(chatId, title, chunk, opts.template, opts.buttons);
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
    const card = buildFeishuMarkdownCard(title, firstChunk, opts.template, {
      buttons: opts.buttons ?? buildFeishuDecisionButtons(firstChunk),
    });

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
      this.rememberCardMarkdown(messageId, firstChunk);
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
        await this.createCardMessage(chatId, title, chunk, opts.template, opts.buttons);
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

  async sendFile(
    chatId: string,
    filePath: string,
    fileName?: string,
  ): Promise<ChannelSendResult> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      throw new Error(`文件不存在：${filePath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`仅支持发送普通文件：${filePath}`);
    }
    if (stat.size > FEISHU_MAX_FILE_BYTES) {
      throw new Error('文件超过飞书 30 MB 发送上限，请直接在桌面端查看');
    }

    const client = this.ensureClient();
    const resolvedName = fileName?.trim() || path.basename(filePath);
    const fileType = resolveFeishuFileType(
      path.extname(filePath) ? filePath : resolvedName,
    );
    const fileStream = fs.createReadStream(filePath);
    let uploadRes: FeishuFileCreateResponse;
    try {
      uploadRes = await client.im.file.create({
        data: {
          file_type: fileType,
          file_name: resolvedName,
          file: fileStream,
        },
      });
    } finally {
      fileStream.destroy();
    }
    if (uploadRes && typeof uploadRes.code === 'number' && uploadRes.code !== 0) {
      throw new Error(`Feishu file upload failed: ${uploadRes.msg ?? uploadRes.code}`);
    }
    const fileKey = uploadRes?.data?.file_key ?? uploadRes?.file_key ?? '';
    if (!fileKey) throw new Error('Feishu file upload returned no file_key');

    const res = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'file',
        content: JSON.stringify({ file_key: fileKey }),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(`Feishu create file message failed: ${res.msg ?? res.code}`);
    }
    const messageId = res?.data?.message_id ?? res?.message_id ?? '';
    if (!messageId) throw new Error('Feishu create file message returned no message_id');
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
    buttons?: IMCardButton[],
  ): Promise<ChannelSendResult> {
    const client = this.ensureClient();
    const card = buildFeishuMarkdownCard(title, markdown, template, {
      buttons: buttons ?? buildFeishuDecisionButtons(markdown),
    });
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
    this.rememberCardMarkdown(messageId, markdown);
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

  private rememberCardMarkdown(messageId: string, markdown: string): void {
    if (!messageId) return;
    if (this.cardMarkdownCache.has(messageId)) this.cardMarkdownCache.delete(messageId);
    this.cardMarkdownCache.set(messageId, markdown);
    while (this.cardMarkdownCache.size > FEISHU_CARD_CACHE_MAX) {
      const oldest = this.cardMarkdownCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cardMarkdownCache.delete(oldest);
    }
  }

  /** Handle a `card.action.trigger` callback and answer with a toast / updated card. */
  private async handleCardAction(raw: unknown): Promise<Record<string, unknown>> {
    const data = (raw ?? {}) as FeishuCardActionEventData;
    const rawValue = data?.action?.value;
    const messageId = data?.context?.open_message_id ?? data?.open_message_id ?? '';
    const event: IMCardActionEvent = {
      channel: 'feishu',
      openId: data?.operator?.open_id ?? '',
      chatId: data?.context?.open_chat_id ?? data?.open_chat_id ?? '',
      messageId,
      value: rawValue && typeof rawValue === 'object' ? (rawValue as Record<string, unknown>) : {},
    };

    const handler = this.cardActionHandler;
    if (!handler) {
      this.log('feishu card action ignored: no handler registered', event.value);
      return { toast: { type: 'info', content: '该操作暂不支持' } };
    }

    let result: IMCardActionResult | void;
    try {
      result = await handler(event);
    } catch (err) {
      this.log('feishu card action handler failed', err);
      return { toast: { type: 'error', content: '处理失败，请稍后再试' } };
    }

    const rawKey = event.value.key;
    const selectedKey = typeof rawKey === 'string' && /^[A-Za-z]$/.test(rawKey) ? rawKey.toUpperCase() : '';
    let finalMarkdown = result?.updatedMarkdown;
    if (!finalMarkdown && messageId && selectedKey) {
      const cached = this.cardMarkdownCache.get(messageId);
      if (cached) finalMarkdown = markDecisionSelected(cached, selectedKey);
    }

    const response: Record<string, unknown> = {};
    const toast =
      result?.toast ??
      (finalMarkdown
        ? { type: 'success' as const, content: selectedKey ? `已选择 ${selectedKey}` : '已提交' }
        : null);
    if (toast) response.toast = toast;
    if (finalMarkdown) {
      // Re-render without buttons so the card is disabled in place and shows the chosen option.
      response.card = {
        type: 'raw',
        data: buildFeishuMarkdownCard('', finalMarkdown, undefined),
      };
    }
    if (Object.keys(response).length === 0) {
      response.toast = { type: 'success', content: '已收到' };
    }
    return response;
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
    const files: FileAttachment[] = [];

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
    } else if (messageType === 'file') {
      const parsed = parseFeishuFileContent(content);
      if (parsed) {
        const attachment = await this.downloadFile(messageId, parsed.fileKey, parsed.fileName);
        if (attachment) files.push(attachment);
      }
    } else {
      return;
    }

    text = text.trim();
    if (!text && attachments.length === 0 && files.length === 0) return;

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
      ...(files.length > 0 ? { files } : {}),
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
      const resourceObj =
        Buffer.isBuffer(resource) || resource instanceof Uint8Array ? null : resource;

      const rawContentType = readHeader(resourceObj?.headers, 'content-type');
      const contentType = rawContentType ? rawContentType.split(';')[0].trim() || 'image/png' : 'image/png';
      const declaredLength = Number(readHeader(resourceObj?.headers, 'content-length') ?? '');
      if (Number.isFinite(declaredLength) && declaredLength > FEISHU_MAX_IMAGE_BYTES) {
        this.log('feishu image exceeds size limit', { messageId, imageKey, declaredLength });
        return null;
      }

      const fileName = `feishu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;
      const filePath = path.join(this.uploadsDir, fileName);

      if (typeof resourceObj?.getReadableStream === 'function') {
        const stream = resourceObj.getReadableStream();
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
      } else if (typeof resourceObj?.writeFile === 'function') {
        await resourceObj.writeFile(filePath);
        const stat = await fs.promises.stat(filePath);
        if (stat.size > FEISHU_MAX_IMAGE_BYTES) {
          await fs.promises.unlink(filePath).catch(() => {});
          this.log('feishu image exceeds size limit', { messageId, imageKey, size: stat.size });
          return null;
        }
      } else if (Buffer.isBuffer(resource) || resource instanceof Uint8Array) {
        await fs.promises.writeFile(filePath, Buffer.from(resource));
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

  private async prepareDownloadStream(
    resource: FeishuDownloadResource,
  ): Promise<{ stream: Readable; cleanup: () => Promise<void> } | null> {
    if (Buffer.isBuffer(resource)) {
      return { stream: Readable.from([resource]), cleanup: async () => {} };
    }
    if (resource instanceof Uint8Array) {
      return { stream: Readable.from([Buffer.from(resource)]), cleanup: async () => {} };
    }
    if (!resource) return null;

    if (typeof (resource as Readable).pipe === 'function') {
      return { stream: resource as Readable, cleanup: async () => {} };
    }
    if (typeof resource.getReadableStream === 'function') {
      const raw = resource.getReadableStream();
      const stream =
        typeof (raw as Readable).pipe === 'function'
          ? (raw as Readable)
          : Readable.from(raw as AsyncIterable<Buffer | Uint8Array | string>);
      return { stream, cleanup: async () => {} };
    }
    if (typeof resource.writeFile === 'function') {
      const tempDir = path.resolve(this.uploadsDir);
      await fs.promises.mkdir(tempDir, { recursive: true });
      const tempPath = path.join(
        tempDir,
        `.feishu-download-${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.tmp`,
      );
      await resource.writeFile(tempPath);
      return {
        stream: fs.createReadStream(tempPath),
        cleanup: async () => {
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
        },
      };
    }
    if (resource.data && (Buffer.isBuffer(resource.data) || resource.data instanceof Uint8Array)) {
      return { stream: Readable.from([Buffer.from(resource.data)]), cleanup: async () => {} };
    }
    return null;
  }

  private async downloadFile(
    messageId: string,
    fileKey: string,
    fileName: string,
  ): Promise<FileAttachment | null> {
    let cleanup: () => Promise<void> = async () => {};
    try {
      const client = this.ensureClient();
      await fs.promises.mkdir(this.uploadsDir, { recursive: true });
      const resource = await client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: 'file' },
      });
      const resourceObj =
        Buffer.isBuffer(resource) || resource instanceof Uint8Array ? null : resource;
      const declaredLength = Number(readHeader(resourceObj?.headers, 'content-length') ?? '');
      if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_FILE_BYTES) {
        this.log('feishu file exceeds size limit', {
          messageId,
          fileKey,
          fileName,
          declaredLength,
        });
        return null;
      }
      const prepared = await this.prepareDownloadStream(resource);
      if (!prepared) {
        this.log('feishu file download returned unsupported payload', { messageId, fileKey });
        return null;
      }
      cleanup = prepared.cleanup;
      return await saveStreamedUpload(this.uploadsDir, prepared.stream, {
        projectId: 'feishu',
        originalName: fileName,
        maxBytes: MAX_UPLOAD_FILE_BYTES,
      });
    } catch (err) {
      if (isFileTooLargeError(err)) {
        this.log('feishu file exceeds 200 MB size limit', { messageId, fileKey, fileName });
      } else {
        this.log('feishu file download failed', err);
      }
      return null;
    } finally {
      await cleanup();
    }
  }
}
