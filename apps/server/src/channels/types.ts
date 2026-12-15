import type { ChannelConnectionState, ImageAttachment } from '@super-agent/protocol';

export interface IncomingChannelMessage {
  channel: 'feishu' | string;
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderId: string;
  text: string;
  attachments?: ImageAttachment[];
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

export interface MarkdownCardOptions {
  /** Feishu card header template, e.g. blue / green / orange / red. */
  template?: string;
  /** Target chat id, required when an update needs to append chunks or degrade to a new card. */
  chatId?: string;
  /** Override the per-card chunk length (defaults to 3600). */
  maxLen?: number;
}

export type ChannelMessageHandler = (message: IncomingChannelMessage) => void | Promise<void>;
export type ChannelStateChangeHandler = (state: ChannelRuntimeState) => void;

export interface IMChannelAdapter {
  id: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  getRuntimeState(): ChannelRuntimeState;
  onMessage(handler: ChannelMessageHandler): void;
  onStateChange(handler: ChannelStateChangeHandler): void;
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
}
