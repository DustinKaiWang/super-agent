import type {
  ChannelConnectionState,
  FileAttachment,
  ImageAttachment,
} from '@super-agent/protocol';

export interface IncomingChannelMessage {
  channel: 'feishu' | string;
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderId: string;
  text: string;
  attachments?: ImageAttachment[];
  files?: FileAttachment[];
  /** Transcript of an inbound voice message (shown at the top of the final reply card). */
  voiceTranscript?: string;
  /** Reaction id already attached by the adapter (e.g. audio download) so the turn reuses it. */
  typingReactionId?: string;
  receivedAt: string;
}

export interface ChannelSendResult {
  messageId: string;
}

export interface ChannelRuntimeState {
  state: ChannelConnectionState;
  lastError: string | null;
  connectedAt: string | null;
}

export interface IMCardButton {
  /** Stable option key, e.g. 'A' | 'B' | 'C'. */
  key: string;
  /** Button text rendered on the card, e.g. 'A · 推荐' | 'B'. */
  label: string;
  /** Text sent back to the agent when the button is clicked, e.g. 'a'. */
  replyText: string;
  primary?: boolean;
  /** Callback payload delivered by the channel on click. */
  value: Record<string, string>;
}

export interface IMCardActionEvent {
  channel: IMChannelId;
  openId: string;
  chatId: string;
  messageId: string;
  value: Record<string, unknown>;
}

export interface IMCardActionResult {
  toast?: { type: 'info' | 'success' | 'warning' | 'error'; content: string };
  updatedMarkdown?: string;
}

/** Execution trace options shared by static cards and streaming replies. */
export interface IMCardTraceOptions {
  /** Ordered execution steps shown in a collapsed `collapsible_panel` below the body. */
  traceSteps?: string[];
  /** Alias of `traceSteps` (accepted for callers that use `steps`). */
  steps?: string[];
  /** Number of tool calls in the trace (used in the panel title). */
  toolCallCount?: number;
  /** Total execution duration in ms (used in panel title + footnote). */
  durationMs?: number;
  /** Optional low-key footer line (e.g. Commander reply footnote). */
  footnote?: string;
}

export interface MarkdownCardOptions extends IMCardTraceOptions {
  /** Feishu card header template, e.g. blue / green / orange / red. */
  template?: string;
  /** Target chat id, required when an update needs to append chunks or degrade to a new card. */
  chatId?: string;
  /** Override the per-card chunk length (defaults to 3600). */
  maxLen?: number;
  /** Optional interactive buttons rendered below the card body. */
  buttons?: IMCardButton[];
  /** Optional voice transcript rendered as a banner before the body. */
  transcript?: string;
  /** Optional compact status tag rendered in the card header. */
  statusTag?: string;
  /** Optional original message id to reply to (channel-native reply when supported). */
  replyToMessageId?: string;
}

export interface ReplyStreamOptions extends IMCardTraceOptions {
  chatId: string;
  title: string;
  template?: string;
  transcript?: string;
  buttons?: IMCardButton[];
  statusTag?: string;
  /** Throttle interval between streaming text updates (ms). */
  throttleMs?: number;
}

export interface ReplyStreamFinishOptions extends IMCardTraceOptions {
  title?: string;
  subtitle?: string;
  template?: string;
  statusTag?: string;
  transcript?: string;
  buttons?: IMCardButton[];
}

/** Handle for an adapter-native streaming reply (CardKit 2.0 or degraded patch). */
export interface ReplyStreamHandle {
  start(initialText?: string): Promise<string | null>;
  pushDelta(fullText: string): void;
  /** Optional throttled progress/status update (thinking / tool call / dispatch). */
  pushProgress?(progress: string): void;
  finish(finalText?: string, opts?: ReplyStreamFinishOptions): Promise<void>;
  abort(errorText: string): Promise<void>;
  getMessageId(): string | null;
}

export type IMChannelId = 'feishu' | string;
export type ChannelMessageHandler = (message: IncomingChannelMessage) => void | Promise<void>;
export type ChannelStateChangeHandler = (state: ChannelRuntimeState) => void;
export type ChannelCardActionHandler = (event: IMCardActionEvent) => Promise<IMCardActionResult | void>;

export interface IMChannelAdapter {
  id: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  getRuntimeState(): ChannelRuntimeState;
  onMessage(handler: ChannelMessageHandler): void;
  onStateChange(handler: ChannelStateChangeHandler): void;
  /** Optional: register a handler for interactive card button / form callbacks. */
  onCardAction?(handler: ChannelCardActionHandler): void;
  sendMarkdownCard(
    chatId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult>;
  updateMarkdownCard(
    messageId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult>;
  sendText(chatId: string, text: string): Promise<ChannelSendResult>;
  /** Optional: create a native streaming reply session (e.g. Feishu CardKit 2.0). */
  createReplyStream?(opts: ReplyStreamOptions): ReplyStreamHandle;
  /** Optional: attach an emoji reaction (e.g. Feishu `Typing`) to a message. Returns reaction id. */
  addReaction?(messageId: string, emojiType?: string): Promise<string | null>;
  /** Optional: remove a previously attached reaction (best effort, never throws). */
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  sendFile?(
    chatId: string,
    filePath: string,
    fileName?: string,
  ): Promise<ChannelSendResult>;
}
