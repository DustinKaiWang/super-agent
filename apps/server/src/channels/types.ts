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

export interface MarkdownCardOptions {
  /** Feishu card header template, e.g. blue / green / orange / red. */
  template?: string;
  /** Target chat id, required when an update needs to append chunks or degrade to a new card. */
  chatId?: string;
  /** Override the per-card chunk length (defaults to 3600). */
  maxLen?: number;
  /** Optional interactive buttons rendered below the card body. */
  buttons?: IMCardButton[];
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
  sendFile?(
    chatId: string,
    filePath: string,
    fileName?: string,
  ): Promise<ChannelSendResult>;
}
