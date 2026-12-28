import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';
import type {
  ChannelConnectionState,
  FeishuAsrProvider,
  FileAttachment,
  ImageAttachment,
} from '@super-agent/protocol';
import {
  isFileTooLargeError,
  MAX_UPLOAD_FILE_BYTES,
  saveStreamedUpload,
} from '../uploads-store.js';
import {
  buildFeishuMarkdownCardV2,
  FEISHU_QUEUE_ACTION_CANCEL,
  FEISHU_QUEUE_ACTION_INTERRUPT,
  FeishuCardStreamSession,
  splitFeishuCardMarkdown,
  type FeishuCardKitClientLike,
  type FeishuCardStreamFinalOptions,
} from './feishu-card.js';
import {
  parseFeishuAudioContent,
  transcribeFeishuAudio,
  type FeishuAudioTranscribeResult,
  type FeishuAudioTranscriptionInput,
  type FeishuSpeechClientLike,
} from './feishu-audio.js';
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
  ReplyStreamFinishOptions,
  ReplyStreamHandle,
  ReplyStreamOptions,
} from './types.ts';

export const FEISHU_CARD_MAX_LEN = 3600;
export const FEISHU_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
/** Feishu `im/v1/images` official upload limit for native image messages. */
export const FEISHU_MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const FEISHU_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_DEDUP_MAX = 500;
export const FEISHU_DEDUP_TTL_MS = 10 * 60 * 1000;
/** Upper bound of the in-memory `messageId -> markdown` LRU used for card callbacks. */
export const FEISHU_CARD_CACHE_MAX = 200;

const FEISHU_NATIVE_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.tiff',
]);

export function isFeishuNativeImageFile(fileName: string): boolean {
  return FEISHU_NATIVE_IMAGE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

/**
 * Extract the real Feishu business error code/message from an SDK error.
 * The Lark SDK throws Axios errors whose `message` is often a generic
 * `Request failed with status code 400`; the useful payload lives under
 * `err.response.data.code` / `err.response.data.msg`.
 */
export function extractFeishuApiError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as {
      response?: { data?: { code?: unknown; msg?: unknown; message?: unknown } };
      code?: unknown;
      msg?: unknown;
      message?: unknown;
    };
    const data = e.response?.data;
    const code = data?.code ?? e.code;
    const msg = data?.msg ?? data?.message ?? e.msg;
    const hasCode = code !== undefined && code !== null && code !== 0;
    const hasMsg = msg !== undefined && msg !== null && String(msg).trim().length > 0;
    if (hasCode || hasMsg) {
      const parts: string[] = [];
      if (code !== undefined && code !== null) parts.push(`code=${String(code)}`);
      if (hasMsg) parts.push(String(msg));
      return parts.join(' ');
    }
    if (typeof e.message === 'string' && e.message.trim()) return e.message.trim();
  }
  return String(err);
}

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

export interface FeishuMessageReplyPayload {
  path: { message_id: string };
  data: { msg_type: string; content: string };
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

export interface FeishuImageCreatePayload {
  data: {
    image_type: 'message' | 'avatar';
    image: Readable | Buffer;
  };
}

export interface FeishuImageCreateResponse {
  code?: number;
  msg?: string;
  image_key?: string;
  data?: { image_key?: string };
}

export interface FeishuResourceResponseLike {
  writeFile?: (filePath: string) => Promise<unknown>;
  getReadableStream?: () => AsyncIterable<Buffer | Uint8Array | string> | NodeJS.ReadableStream;
  headers?: Record<string, unknown>;
  data?: Buffer | Uint8Array;
}

export type FeishuDownloadResource = FeishuResourceResponseLike | Buffer | Uint8Array;

export interface FeishuMessageReactionResponse {
  code?: number;
  msg?: string;
  data?: { reaction_id?: string };
}

export interface FeishuMessageReactionApi {
  create?: (payload: {
    path: { message_id: string };
    data: { reaction_type: { emoji_type: string } };
  }) => Promise<FeishuMessageReactionResponse>;
  delete?: (payload: {
    path: { message_id: string; reaction_id: string };
  }) => Promise<FeishuMessageReactionResponse>;
}

export interface FeishuMessageItem {
  message_id?: string;
  upper_message_id?: string;
  msg_type?: string;
  body?: { content?: string };
  sender?: { id?: string; sender_name?: string };
}

export interface FeishuMessageGetPayload {
  path: { message_id: string };
  params?: { user_id_type?: 'open_id' | 'union_id' | 'user_id'; with_sender_name?: boolean };
}

export interface FeishuMessageGetResponse {
  code?: number;
  msg?: string;
  data?: { items?: FeishuMessageItem[] };
}

export interface FeishuSdkClientLike {
  im: {
    message: {
      create: (payload: FeishuMessageCreatePayload) => Promise<FeishuMessageCreateResponse>;
      patch: (payload: FeishuMessagePatchPayload) => Promise<FeishuMessagePatchResponse>;
      reply?: (payload: FeishuMessageReplyPayload) => Promise<FeishuMessageCreateResponse>;
      get?: (payload: FeishuMessageGetPayload) => Promise<FeishuMessageGetResponse>;
    };
    v1?: {
      message?: {
        get?: (payload: FeishuMessageGetPayload) => Promise<FeishuMessageGetResponse>;
      };
      messageReaction?: FeishuMessageReactionApi;
    };
    messageReaction?: FeishuMessageReactionApi;
    file: {
      create: (payload: FeishuFileCreatePayload) => Promise<FeishuFileCreateResponse>;
    };
    image?: {
      create: (payload: FeishuImageCreatePayload) => Promise<FeishuImageCreateResponse>;
    };
    messageResource: {
      get: (payload: {
        path: { message_id: string; file_key: string };
        params: { type: string };
      }) => Promise<FeishuDownloadResource>;
    };
  };
  cardkit?: FeishuCardKitClientLike['cardkit'];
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
  asrProvider?: FeishuAsrProvider;
  asrBaseUrl?: string;
  asrApiKey?: string;
  asrModel?: string;
  /** Test seam: override the audio transcription implementation. */
  transcribeAudio?: (
    input: FeishuAudioTranscriptionInput,
  ) => Promise<FeishuAudioTranscribeResult>;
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
    parent_id?: string;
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
  /** Optional voice transcript banner rendered before the body. */
  transcript?: string;
  /** Optional compact status tag rendered in the header. */
  statusTag?: string;
  /** Ordered execution steps collapsed into a `collapsible_panel` below the body. */
  traceSteps?: string[];
  /** Alias of `traceSteps`. */
  steps?: string[];
  /** Number of tool calls in the trace (used in the panel title). */
  toolCallCount?: number;
  /** Total execution duration in ms (used in panel title). */
  durationMs?: number;
  /** Optional low-key grey footnote rendered at the bottom of the card. */
  footnote?: string;
}

/* ============================================================
   DECISION OPTIONS (待决策 A/B/C/D or 1/2/3/4)
   ============================================================ */

export interface FeishuDecisionOption {
  key: string;
  label: string;
  replyText: string;
  primary: boolean;
}

const FEISHU_DECISION_MARKDOWN_HEADING_RE = /^#{1,6}\s+/;
const FEISHU_DECISION_DIVIDER_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const FEISHU_DECISION_PAREN_RE = /^[（(][^（）()\n]{1,20}[）)]/;
const FEISHU_DECISION_BOLD_LABEL_RE = /^(?:[-*+]\s+)?(?:\*\*([^*\n]+)\*\*|__([^_\n]+)__)/;
const FEISHU_DECISION_LINE_RE =
  /^(?:[-*+]\s+)?\*{0,2}\s*([A-Za-z])\s*(?:\[\s*推荐\s*\]|（\s*推荐\s*）|\(\s*推荐\s*\)|【\s*推荐\s*】)?\s*\*{0,2}\s*(?:[.、:：)）]\s*|\s*$)/;
const FEISHU_DECISION_NUMBER_LINE_RE =
  /^(?:[-*+]\s+)?\*{0,2}\s*([1-4])\s*\*{0,2}\s*[.、:：)）]\s*\*{0,2}(?!\d)/;

interface FeishuDecisionFence {
  char: '`' | '~';
  length: number;
}

function parseFeishuDecisionFenceStart(line: string): FeishuDecisionFence | null {
  const match = line.match(/^(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1] ?? '';
  const info = match[2] ?? '';
  const char = marker.charAt(0);
  if (char !== '`' && char !== '~') return null;
  if (char === '`' && info.includes('`')) return null;
  return { char, length: marker.length };
}

function isFeishuDecisionFenceClose(line: string, fence: FeishuDecisionFence): boolean {
  const match = line.match(/^(`{3,}|~{3,})\s*$/);
  if (!match) return false;
  const marker = match[1] ?? '';
  return marker.charAt(0) === fence.char && marker.length >= fence.length;
}

function isNegativeDecisionPlaceholder(text: string): boolean {
  let value = text.trim();
  value = value.replace(/[。.!！]+$/u, '').trim();
  value = value.replace(/^[*_`~（(【\[]+/, '').replace(/[*_`~）)】\]]+$/, '').trim();
  value = value.replace(/[。.!！]+$/u, '').trim();
  const normalized = value.toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return false;
  if (/^(?:暂无|无|没有|无需|不需要|none|n\/a|na|null|nil|empty|-|—|\/)$/.test(normalized)) {
    return true;
  }
  return /^(?:暂无|无|没有|无需)(?:待决策|决策)(?:事项|项)?$/.test(normalized);
}

/** Only a standalone `待决策` heading/label line opens a decision block. */
function classifyDecisionHeadingLine(rawLine: string): 'none' | 'heading' | 'empty' {
  let text = rawLine.trim();
  if (!text) return 'none';

  const headingMatch = text.match(/^#{1,6}\s+(.*)$/);
  if (headingMatch) {
    text = (headingMatch[1] ?? '').trim();
  } else {
    const bulletMatch = text.match(/^[-*+]\s+(.*)$/);
    if (bulletMatch) text = (bulletMatch[1] ?? '').trim();
  }
  if (!text) return 'none';

  let rest = '';
  if (text.startsWith('**待决策**')) {
    rest = text.slice('**待决策**'.length);
  } else if (text.startsWith('__待决策__')) {
    rest = text.slice('__待决策__'.length);
  } else if (text.startsWith('待决策')) {
    rest = text.slice('待决策'.length);
  } else {
    return 'none';
  }

  rest = rest.trim();
  if (!rest) return 'heading';

  const parenMatch = rest.match(FEISHU_DECISION_PAREN_RE);
  if (parenMatch) {
    rest = rest.slice(parenMatch[0].length).trim();
    if (!rest) return 'heading';
  }

  if (!/^[：:]/.test(rest)) return 'none';
  const detail = rest.slice(1).trim();
  if (detail && isNegativeDecisionPlaceholder(detail)) return 'empty';
  return 'heading';
}

function isDecisionBlockBoundary(line: string): boolean {
  if (FEISHU_DECISION_MARKDOWN_HEADING_RE.test(line)) return true;
  if (FEISHU_DECISION_DIVIDER_RE.test(line)) return true;
  if (FEISHU_DECISION_NUMBER_LINE_RE.test(line) || FEISHU_DECISION_LINE_RE.test(line)) {
    return false;
  }

  const boldMatch = line.match(FEISHU_DECISION_BOLD_LABEL_RE);
  if (!boldMatch) return false;
  const label = (boldMatch[1] ?? boldMatch[2] ?? '').trim();
  if (!label || label.length > 30) return false;
  if (/[。！？!?]/.test(label) || /[：:]$/.test(label)) return false;
  if (/^(?:请|是否|选择|确认|需要)/.test(label)) return false;
  return true;
}

/**
 * Extract the `待决策` options from a Markdown reply.
 *
 * Supports both letter options (`A-D`) and numeric options (`1-4`, written as
 * `1.` / `1)` / `1）` / `1、` / `- 1.` / `* 1.` / `**1.**`). Only lines below a
 * `待决策` heading are parsed, so ordinary ordered/bullet lists in the
 * surrounding report never turn into buttons. Up to 4 unique keys are returned
 * in source order; options marked `推荐` become `primary` with a `（推荐）` label.
 */
export function extractDecisionOptions(markdown: string): FeishuDecisionOption[] {
  if (typeof markdown !== 'string' || !markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const options: FeishuDecisionOption[] = [];
  const seen = new Set<string>();
  let fence: FeishuDecisionFence | null = null;
  let inDecisionBlock = false;

  for (let i = 0; i < lines.length && options.length < 4; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;

    if (fence) {
      if (isFeishuDecisionFenceClose(line, fence)) fence = null;
      continue;
    }

    const fenceStart = parseFeishuDecisionFenceStart(line);
    if (fenceStart) {
      if (inDecisionBlock) break;
      fence = fenceStart;
      continue;
    }

    if (!inDecisionBlock) {
      if (classifyDecisionHeadingLine(line) === 'heading') inDecisionBlock = true;
      continue;
    }

    if (isDecisionBlockBoundary(line) || classifyDecisionHeadingLine(line) !== 'none') break;

    let key = '';
    const numberMatch = line.match(FEISHU_DECISION_NUMBER_LINE_RE);
    if (numberMatch) {
      key = numberMatch[1] ?? '';
    } else {
      const letterMatch = line.match(FEISHU_DECISION_LINE_RE);
      if (letterMatch) key = (letterMatch[1] ?? '').toUpperCase();
    }
    if (!key) continue;
    const isNumeric = /^[1-4]$/.test(key);
    const isLetter = /^[A-D]$/.test(key);
    if ((!isNumeric && !isLetter) || seen.has(key)) continue;

    const primary = /推荐/.test(line);
    seen.add(key);
    options.push({
      key,
      label: primary ? `选 ${key}（推荐）` : `选 ${key}`,
      // Numeric options echo the user's manual `1/2/3/4` input verbatim;
      // letter options keep the historical lowercase reply text (`a/b/c/d`).
      replyText: isNumeric ? key : key.toLowerCase(),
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
    value: {
      action: 'decision',
      key: option.key,
      choice: option.key,
      replyText: option.replyText,
    },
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

  return buildFeishuMarkdownCardV2(content, {
    title: withHeader ? title : undefined,
    template: withHeader ? (typeof template === 'string' && template.trim() ? template : 'blue') : undefined,
    header: withHeader,
    buttons: options.buttons,
    transcript: options.transcript,
    statusTag: options.statusTag,
    traceSteps: options.traceSteps,
    steps: options.steps,
    toolCallCount: options.toolCallCount,
    durationMs: options.durationMs,
    footnote: options.footnote,
  });
}

/**
 * Split over-long Markdown into Feishu-card-sized chunks along line boundaries,
 * closing and re-opening fenced code blocks so no chunk has an unbalanced fence.
 */
export function chunkMarkdownForFeishu(markdown: string, maxLen = FEISHU_CARD_MAX_LEN): string[] {
  return splitFeishuCardMarkdown(markdown, maxLen);
}

/* ============================================================
   MESSAGE SUMMARY HELPERS (QUOTE / MERGE_FORWARD)
   ============================================================ */

/** Extract a concise readable summary from a Feishu message item. */
export function extractFeishuMessageSummary(item: {
  msg_type?: string;
  body?: { content?: string };
}): string {
  const msgType = typeof item?.msg_type === 'string' ? item.msg_type : '';
  const content = typeof item?.body?.content === 'string' ? item.body.content : '';
  switch (msgType) {
    case 'text':
      return parseFeishuTextContent(content);
    case 'post':
      return parseFeishuPostContent(content).text;
    case 'image':
      return '[图片]';
    case 'audio':
      return '[语音]';
    case 'media':
      return '[视频]';
    case 'sticker':
      return '[表情]';
    case 'merge_forward':
      return '[合并转发]';
    case 'interactive':
      return '[卡片消息]';
    case 'file': {
      const parsed = parseFeishuFileContent(content);
      return parsed ? `[文件：${parsed.fileName}]` : '[文件]';
    }
    default: {
      if (!content.trim()) return '';
      try {
        const parsed = JSON.parse(content) as { text?: unknown; title?: unknown };
        const text =
          typeof parsed?.text === 'string'
            ? parsed.text
            : typeof parsed?.title === 'string'
              ? parsed.title
              : '';
        return text.trim() || content;
      } catch {
        return content;
      }
    }
  }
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
  private readonly asrProvider: FeishuAsrProvider;
  private readonly asrBaseUrl: string;
  private readonly asrApiKey: string;
  private readonly asrModel: string;
  private readonly transcribeAudio?: (
    input: FeishuAudioTranscriptionInput,
  ) => Promise<FeishuAudioTranscribeResult>;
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
    this.asrProvider = opts.asrProvider ?? 'feishu';
    this.asrBaseUrl = opts.asrBaseUrl ?? '';
    this.asrApiKey = opts.asrApiKey ?? '';
    this.asrModel = opts.asrModel ?? '';
    this.transcribeAudio = opts.transcribeAudio;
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
    const buttons = opts.buttons ?? buildFeishuDecisionButtons(markdown);
    let first: ChannelSendResult | null = null;
    for (let i = 0; i < chunks.length; i += 1) {
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      const sent = await this.createCardMessage(chatId, title, chunks[i] ?? '', opts.template, {
        buttons: isLast ? buttons : [],
        transcript: isFirst ? opts.transcript : undefined,
        statusTag: isFirst ? opts.statusTag : undefined,
        traceSteps: isLast ? opts.traceSteps : undefined,
        steps: isLast ? opts.steps : undefined,
        toolCallCount: isLast ? opts.toolCallCount : undefined,
        durationMs: isLast ? opts.durationMs : undefined,
        footnote: isLast ? opts.footnote : undefined,
        replyToMessageId: isFirst ? opts.replyToMessageId : undefined,
      });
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
    const buttons = opts.buttons ?? buildFeishuDecisionButtons(markdown);
    const card = buildFeishuMarkdownCard(title, firstChunk, opts.template, {
      buttons: rest.length === 0 ? buttons : [],
      transcript: opts.transcript,
      statusTag: opts.statusTag,
      traceSteps: rest.length === 0 ? opts.traceSteps : undefined,
      steps: rest.length === 0 ? opts.steps : undefined,
      toolCallCount: rest.length === 0 ? opts.toolCallCount : undefined,
      durationMs: rest.length === 0 ? opts.durationMs : undefined,
      footnote: rest.length === 0 ? opts.footnote : undefined,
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
      for (let i = 0; i < rest.length; i += 1) {
        const isLast = i === rest.length - 1;
        await this.createCardMessage(chatId, title, rest[i] ?? '', opts.template, {
          buttons: isLast ? buttons : [],
          traceSteps: isLast ? opts.traceSteps : undefined,
          steps: isLast ? opts.steps : undefined,
          toolCallCount: isLast ? opts.toolCallCount : undefined,
          durationMs: isLast ? opts.durationMs : undefined,
          footnote: isLast ? opts.footnote : undefined,
        });
      }
    }

    return { messageId };
  }

  /* ---------- IMChannelAdapter: streaming & reactions ---------- */

  createReplyStream(opts: ReplyStreamOptions): ReplyStreamHandle {
    const client = this.ensureClient();
    const session = new FeishuCardStreamSession({
      client: client as unknown as FeishuCardKitClientLike,
      title: opts.title,
      template: opts.template,
      transcript: opts.transcript,
      buttons: opts.buttons,
      statusTag: opts.statusTag,
      traceSteps: opts.traceSteps,
      steps: opts.steps,
      toolCallCount: opts.toolCallCount,
      durationMs: opts.durationMs,
      footnote: opts.footnote,
      throttleMs: opts.throttleMs,
      onLog: this.log,
      sendCardById: async (cardId) => {
        const res = await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: opts.chatId,
            msg_type: 'interactive',
            content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
          },
        });
        if (res && typeof res.code === 'number' && res.code !== 0) {
          throw new Error(`Feishu create card message failed: ${res.msg ?? res.code}`);
        }
        const messageId = res?.data?.message_id ?? res?.message_id ?? '';
        if (!messageId) throw new Error('Feishu create card message returned no message_id');
        return messageId;
      },
      sendFallbackCard: async (card) => {
        const res = await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: opts.chatId,
            msg_type: 'interactive',
            content: JSON.stringify(card),
          },
        });
        if (res && typeof res.code === 'number' && res.code !== 0) {
          throw new Error(`Feishu create message failed: ${res.msg ?? res.code}`);
        }
        const messageId = res?.data?.message_id ?? res?.message_id ?? '';
        if (!messageId) throw new Error('Feishu create message returned no message_id');
        return messageId;
      },
      patchFallbackCard: async (messageId, card) => {
        const res = await client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        });
        if (res && typeof res.code === 'number' && res.code !== 0) {
          throw new Error(`Feishu patch message failed: ${res.msg ?? res.code}`);
        }
      },
    });

    let latestText = '';
    return {
      start: (initialText?: string) => {
        if (typeof initialText === 'string') latestText = initialText;
        return session.start(initialText);
      },
      pushDelta: (fullText: string) => {
        latestText = fullText;
        session.pushDelta(fullText);
      },
      pushProgress: (progress: string) => {
        session.pushProgress(progress);
      },
      finish: async (finalText?: string, finalOptions: ReplyStreamFinishOptions = {}) => {
        const text = finalText ?? latestText;
        await session.finish(text, finalOptions as FeishuCardStreamFinalOptions);
        const messageId = session.getMessageId();
        if (messageId) this.rememberCardMarkdown(messageId, text);
      },
      abort: async (errorText: string) => {
        await session.abort(errorText);
        const messageId = session.getMessageId();
        if (messageId) this.rememberCardMarkdown(messageId, errorText);
      },
      getMessageId: () => session.getMessageId(),
    };
  }

  private getReactionApi(): FeishuMessageReactionApi | null {
    try {
      const client = this.ensureClient();
      return client.im.messageReaction ?? client.im.v1?.messageReaction ?? null;
    } catch {
      return null;
    }
  }

  async addReaction(messageId: string, emojiType = 'Typing'): Promise<string | null> {
    if (!messageId) return null;
    try {
      const api = this.getReactionApi();
      if (!api?.create) return null;
      const res = await api.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) return null;
      const reactionId = res?.data?.reaction_id;
      return typeof reactionId === 'string' && reactionId ? reactionId : null;
    } catch (err) {
      this.log('feishu add reaction failed', err);
      return null;
    }
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!messageId || !reactionId) return;
    try {
      const api = this.getReactionApi();
      if (!api?.delete) return;
      const res = await api.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        this.log('feishu remove reaction failed', res.msg ?? res.code);
      }
    } catch (err) {
      this.log('feishu remove reaction failed', err);
    }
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
    const extSource = path.extname(resolvedName) ? resolvedName : filePath;
    const canSendAsImage =
      isFeishuNativeImageFile(extSource) &&
      stat.size <= FEISHU_MAX_IMAGE_UPLOAD_BYTES &&
      typeof client.im.image?.create === 'function';

    if (canSendAsImage) {
      try {
        return await this.sendImageFile(client, chatId, filePath);
      } catch (err) {
        this.log(
          `feishu image send failed, degrading to file upload: ${resolvedName} (${extractFeishuApiError(err)})`,
          err,
        );
      }
    }
    return this.sendFileAsAttachment(client, chatId, filePath, resolvedName);
  }

  private async sendImageFile(
    client: FeishuSdkClientLike,
    chatId: string,
    filePath: string,
  ): Promise<ChannelSendResult> {
    const imageApi = client.im.image;
    if (!imageApi?.create) {
      throw new Error('Feishu image upload API unavailable');
    }
    const imageStream = fs.createReadStream(filePath);
    imageStream.on('error', () => {});
    let uploadRes: FeishuImageCreateResponse;
    try {
      uploadRes = await imageApi.create({
        data: { image_type: 'message', image: imageStream },
      });
    } catch (err) {
      throw new Error(`Feishu image upload failed: ${extractFeishuApiError(err)}`);
    } finally {
      imageStream.destroy();
    }
    if (uploadRes && typeof uploadRes.code === 'number' && uploadRes.code !== 0) {
      throw new Error(
        `Feishu image upload failed: ${uploadRes.msg ?? ''} (code ${uploadRes.code})`.trim(),
      );
    }
    const imageKey = uploadRes?.data?.image_key ?? uploadRes?.image_key ?? '';
    if (!imageKey) throw new Error('Feishu image upload returned no image_key');

    let res: FeishuMessageCreateResponse;
    try {
      res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
        },
      });
    } catch (err) {
      throw new Error(`Feishu create image message failed: ${extractFeishuApiError(err)}`);
    }
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(
        `Feishu create image message failed: ${res.msg ?? ''} (code ${res.code})`.trim(),
      );
    }
    const messageId = res?.data?.message_id ?? res?.message_id ?? '';
    if (!messageId) throw new Error('Feishu create image message returned no message_id');
    return { messageId };
  }

  private async sendFileAsAttachment(
    client: FeishuSdkClientLike,
    chatId: string,
    filePath: string,
    resolvedName: string,
  ): Promise<ChannelSendResult> {
    const fileType = resolveFeishuFileType(
      path.extname(filePath) ? filePath : resolvedName,
    );
    const fileStream = fs.createReadStream(filePath);
    fileStream.on('error', () => {});
    let uploadRes: FeishuFileCreateResponse;
    try {
      uploadRes = await client.im.file.create({
        data: {
          file_type: fileType,
          file_name: resolvedName,
          file: fileStream,
        },
      });
    } catch (err) {
      throw new Error(`Feishu file upload failed: ${extractFeishuApiError(err)}`);
    } finally {
      fileStream.destroy();
    }
    if (uploadRes && typeof uploadRes.code === 'number' && uploadRes.code !== 0) {
      throw new Error(
        `Feishu file upload failed: ${uploadRes.msg ?? ''} (code ${uploadRes.code})`.trim(),
      );
    }
    const fileKey = uploadRes?.data?.file_key ?? uploadRes?.file_key ?? '';
    if (!fileKey) throw new Error('Feishu file upload returned no file_key');

    let res: FeishuMessageCreateResponse;
    try {
      res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'file',
          content: JSON.stringify({ file_key: fileKey }),
        },
      });
    } catch (err) {
      throw new Error(`Feishu create file message failed: ${extractFeishuApiError(err)}`);
    }
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(
        `Feishu create file message failed: ${res.msg ?? ''} (code ${res.code})`.trim(),
      );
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
    options: FeishuCardBuildOptions & { replyToMessageId?: string } = {},
  ): Promise<ChannelSendResult> {
    const client = this.ensureClient();
    const card = buildFeishuMarkdownCard(title, markdown, template, options);
    const content = JSON.stringify(card);
    let res: FeishuMessageCreateResponse;
    if (options.replyToMessageId && typeof client.im.message.reply === 'function') {
      res = await client.im.message.reply({
        path: { message_id: options.replyToMessageId },
        data: { msg_type: 'interactive', content },
      });
    } else {
      res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content,
        },
      });
    }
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

    // Structured queue actions (interrupt / cancel) must never fall through to
    // the decision-selection fallback (which would derive a reply key/card).
    const actionName = typeof event.value.action === 'string' ? event.value.action.trim() : '';
    if (
      actionName === FEISHU_QUEUE_ACTION_INTERRUPT ||
      actionName === FEISHU_QUEUE_ACTION_CANCEL
    ) {
      const response: Record<string, unknown> = {};
      if (result?.toast) response.toast = result.toast;
      if (result?.updatedMarkdown) {
        response.card = {
          type: 'raw',
          data: buildFeishuMarkdownCard('', result.updatedMarkdown, undefined),
        };
      }
      if (Object.keys(response).length === 0) {
        response.toast = { type: 'info', content: '已处理' };
      }
      return response;
    }

    const keyCandidates = [event.value.key, event.value.choice, event.value.replyText];
    let selectedKey = '';
    for (const candidate of keyCandidates) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (/^[1-4]$/.test(trimmed)) {
        selectedKey = trimmed;
        break;
      }
      if (/^[A-Za-z]$/.test(trimmed)) {
        selectedKey = trimmed.toUpperCase();
        break;
      }
    }
    const rawChoice = typeof event.value.choice === 'string' ? event.value.choice.trim() : '';
    const rawReplyText = typeof event.value.replyText === 'string' ? event.value.replyText.trim() : '';
    const choiceLabel = rawChoice || rawReplyText || selectedKey;
    let finalMarkdown = result?.updatedMarkdown;
    if (!finalMarkdown && messageId && selectedKey) {
      const cached = this.cardMarkdownCache.get(messageId);
      if (cached) finalMarkdown = markDecisionSelected(cached, selectedKey);
    }

    const response: Record<string, unknown> = {};
    const toast =
      result?.toast ??
      (finalMarkdown
        ? {
            type: 'success' as const,
            content: selectedKey
              ? `已选择 ${selectedKey}`
              : choiceLabel
                ? `已选择 ${choiceLabel}`
                : '已提交',
          }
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
    const chatId = typeof message.chat_id === 'string' ? message.chat_id : '';
    const parentId = typeof message.parent_id === 'string' ? message.parent_id.trim() : '';
    let text = '';
    let voiceTranscript: string | undefined;
    let typingReactionId: string | undefined;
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
    } else if (messageType === 'audio') {
      const audio = await this.processAudioMessage(messageId, chatId, content);
      if (!audio) return;
      text = audio.text;
      voiceTranscript = audio.text;
      typingReactionId = audio.reactionId ?? undefined;
    } else if (messageType === 'merge_forward') {
      text = await this.extractMergeForwardText(content, messageId);
    } else {
      if (messageType) {
        await this.sendNoticeCard(
          chatId,
          '暂不支持该消息类型',
          `暂不支持 ${messageType} 类型消息，建议改发文字、语音、图片或文件。`,
          'orange',
        );
      }
      return;
    }

    text = text.trim();
    if (!text && attachments.length === 0 && files.length === 0) return;

    if (parentId) {
      const quotePrefix = await this.buildParentQuotePrefix(parentId);
      if (quotePrefix) text = text ? `${quotePrefix}\n\n${text}` : quotePrefix;
    }

    const incoming: IncomingChannelMessage = {
      channel: 'feishu',
      messageId,
      chatId,
      chatType: message.chat_type === 'group' ? 'group' : 'p2p',
      senderId:
        data.sender?.sender_id?.open_id ??
        data.sender?.sender_id?.user_id ??
        data.sender?.sender_id?.union_id ??
        '',
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(voiceTranscript ? { voiceTranscript } : {}),
      ...(typingReactionId ? { typingReactionId } : {}),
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

  private async sendNoticeCard(
    chatId: string,
    title: string,
    markdown: string,
    template?: string,
  ): Promise<void> {
    if (!chatId) return;
    try {
      await this.sendMarkdownCard(chatId, title, markdown, { template });
    } catch (err) {
      this.log('feishu notice card failed', err);
    }
  }

  private async processAudioMessage(
    messageId: string,
    chatId: string,
    content: string,
  ): Promise<{ text: string; reactionId: string | null } | null> {
    const parsed = parseFeishuAudioContent(content);
    if (!parsed) {
      await this.sendNoticeCard(
        chatId,
        '语音消息解析失败',
        '无法解析该语音消息，请重新发送或改用文字消息。',
        'red',
      );
      return null;
    }

    const reactionId = await this.addReaction(messageId, 'Typing');
    let keepReaction = false;
    try {
      if (this.asrProvider === 'off') {
        await this.sendNoticeCard(
          chatId,
          '语音识别已关闭',
          '语音识别已关闭，无法转写语音消息。\n\n可在「设置 → 消息通道 → 飞书 → 语音转文字」开启后重试，或直接发送文字消息。',
          'orange',
        );
        return null;
      }

      let audioBytes: Buffer | null = null;
      try {
        const client = this.ensureClient();
        const resource = await client.im.messageResource.get({
          path: { message_id: messageId, file_key: parsed.fileKey },
          params: { type: 'file' },
        });
        audioBytes = await this.readResourceBytes(resource);
      } catch (err) {
        this.log('feishu audio download failed', err);
      }
      if (!audioBytes || audioBytes.byteLength === 0) {
        await this.sendNoticeCard(
          chatId,
          '语音下载失败',
          '语音文件下载失败或内容为空，请重新发送语音或改用文字消息。',
          'red',
        );
        return null;
      }

      let result: FeishuAudioTranscribeResult;
      try {
        const transcribe =
          this.transcribeAudio ??
          ((input: FeishuAudioTranscriptionInput) =>
            transcribeFeishuAudio(input, {
              provider: this.asrProvider,
              feishuClient: this.ensureClient() as unknown as FeishuSpeechClientLike,
              asrApiUrl: this.asrBaseUrl,
              asrApiKey: this.asrApiKey,
              asrModel: this.asrModel,
            }));
        result = await transcribe({
          audioBytes,
          durationMs: parsed.durationMs,
          fileName: `feishu-${messageId}.ogg`,
        });
      } catch (err) {
        this.log('feishu audio transcribe failed', err);
        result = {
          ok: false,
          code: 'asr_failed',
          userMessage: '语音转写失败，请稍后重试或改用文字消息。',
        };
      }

      if (!result.ok) {
        this.log(
          `[feishu] voice transcription failed: code=${result.code} detail=${result.detail ?? ''}`,
        );
        const template = result.code === 'permission_denied' ? 'orange' : 'red';
        await this.sendNoticeCard(
          chatId,
          '语音转写失败',
          result.userMessage || '语音转写失败，请稍后重试或改用文字消息。',
          template,
        );
        return null;
      }
      const transcript = result.text.trim();
      if (!transcript) {
        await this.sendNoticeCard(
          chatId,
          '语音转写失败',
          '未识别到有效语音内容，请重试或改用文字消息。',
          'red',
        );
        return null;
      }
      keepReaction = true;
      return { text: transcript, reactionId };
    } finally {
      if (!keepReaction && reactionId) {
        await this.removeReaction(messageId, reactionId);
      }
    }
  }

  private async readResourceBytes(resource: FeishuDownloadResource): Promise<Buffer | null> {
    if (Buffer.isBuffer(resource)) return Buffer.from(resource);
    if (resource instanceof Uint8Array) return Buffer.from(resource);
    if (!resource) return null;
    if (typeof (resource as unknown as Readable).pipe === 'function') {
      const chunks: Buffer[] = [];
      for await (const chunk of resource as unknown as AsyncIterable<
        Buffer | Uint8Array | string
      >) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
    if (typeof resource.getReadableStream === 'function') {
      const chunks: Buffer[] = [];
      for await (const chunk of resource.getReadableStream() as AsyncIterable<
        Buffer | Uint8Array | string
      >) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
    if (resource.data && (Buffer.isBuffer(resource.data) || resource.data instanceof Uint8Array)) {
      return Buffer.from(resource.data);
    }
    if (typeof resource.writeFile === 'function') {
      await fs.promises.mkdir(this.uploadsDir, { recursive: true });
      const tempPath = path.join(
        this.uploadsDir,
        `.feishu-audio-${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.tmp`,
      );
      try {
        await resource.writeFile(tempPath);
        return await fs.promises.readFile(tempPath);
      } finally {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
    return null;
  }

  private async getMessageItems(messageId: string): Promise<FeishuMessageItem[]> {
    if (!messageId) return [];
    try {
      const client = this.ensureClient();
      const getFn = client.im.message.get ?? client.im.v1?.message?.get;
      if (typeof getFn !== 'function') return [];
      const res = await getFn({
        path: { message_id: messageId },
        params: { user_id_type: 'open_id' },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) return [];
      const items = res?.data?.items;
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  private async buildParentQuotePrefix(parentId: string): Promise<string> {
    if (!parentId) return '';
    const items = await this.getMessageItems(parentId);
    const first = items[0];
    if (!first) return '';
    let summary = extractFeishuMessageSummary(first).replace(/\s+/g, ' ').trim();
    if (!summary) return '';
    if (summary.length > 300) summary = `${summary.slice(0, 300)}…`;
    return `[引用回复：“${summary}”]`;
  }

  private async extractMergeForwardText(content: string, messageId: string): Promise<string> {
    let targetId = messageId;
    let nestedSummary = '';
    try {
      const parsed = JSON.parse(content) as {
        message_id?: unknown;
        text?: unknown;
        title?: unknown;
      };
      if (typeof parsed?.message_id === 'string' && parsed.message_id.trim()) {
        targetId = parsed.message_id.trim();
      }
      if (typeof parsed?.title === 'string' && parsed.title.trim()) {
        nestedSummary = parsed.title.trim();
      }
      if (typeof parsed?.text === 'string' && parsed.text.trim()) {
        nestedSummary = [nestedSummary, parsed.text.trim()].filter(Boolean).join('\n');
      }
    } catch {
      // Tolerate non-JSON content.
    }

    let items = await this.getMessageItems(targetId);
    if (items.length === 0 && targetId !== messageId) {
      items = await this.getMessageItems(messageId);
    }
    const lines: string[] = [];
    for (const item of items) {
      const summary = extractFeishuMessageSummary(item).replace(/\s+/g, ' ').trim();
      if (summary) lines.push(summary);
    }
    if (lines.length === 0 && nestedSummary) lines.push(nestedSummary);
    if (lines.length === 0 && content.trim()) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        const candidates = ['title', 'text', 'summary']
          .map((key) => parsed?.[key])
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
        if (candidates.length > 0) lines.push(candidates.join('\n'));
      } catch {
        lines.push(content.trim());
      }
    }

    let text = lines.join('\n').trim();
    const MAX_MERGE_FORWARD_CHARS = 1500;
    if (text.length > MAX_MERGE_FORWARD_CHARS) {
      text = `${text.slice(0, MAX_MERGE_FORWARD_CHARS)}…`;
    }
    if (!text) return '（合并转发消息，未能提取到文本内容）';
    return `[合并转发消息]\n${text}`;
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
