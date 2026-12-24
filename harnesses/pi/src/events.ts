import type { AgentSessionEvent } from '@mariozechner/pi-coding-agent';
import type {
  ContextTokensScope,
  HarnessActivityPhase,
  HarnessEvent,
  UsageStats,
} from '@super-agent/protocol';

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: 'message_update' }>;
type AssistantMessageLike = Extract<
  MessageUpdateEvent['assistantMessageEvent'],
  { partial: unknown }
>['partial'];
type StopReason = AssistantMessageLike['stopReason'];
type PiUsage = AssistantMessageLike['usage'];

export const DEFAULT_ACTIVITY_THROTTLE_MS = 3_000;
const MAX_TOOL_PAYLOAD_CHARS = 16_000;

export interface ActivitySnapshot {
  phase: HarnessActivityPhase;
  tool?: string;
}

/**
 * Throttles lightweight `activity` heartbeat events so long thinking or
 * tool-arg streaming keeps the control-plane watchdog armed without flooding.
 */
export class ActivityTracker {
  private readonly throttleMs: number;
  private lastEmitAt: number | null = null;
  private lastPhase: HarnessActivityPhase | null = null;
  private lastTool: string | undefined;

  constructor(options: { throttleMs?: number } = {}) {
    this.throttleMs =
      options.throttleMs !== undefined && options.throttleMs >= 0
        ? options.throttleMs
        : DEFAULT_ACTIVITY_THROTTLE_MS;
  }

  noteTextDelta(now: number = Date.now()): void {
    this.lastEmitAt = now;
    this.lastPhase = 'streaming';
    this.lastTool = undefined;
  }

  observe(
    phase: HarnessActivityPhase,
    tool?: string,
    now: number = Date.now(),
  ): ActivitySnapshot | null {
    const cleanTool = tool && tool.trim() ? tool.trim() : undefined;
    const phaseChanged = phase !== this.lastPhase || cleanTool !== this.lastTool;
    const elapsed = this.lastEmitAt === null ? Number.POSITIVE_INFINITY : now - this.lastEmitAt;

    if (!phaseChanged && elapsed < this.throttleMs) {
      return null;
    }

    this.lastEmitAt = now;
    this.lastPhase = phase;
    this.lastTool = cleanTool;
    return cleanTool ? { phase, tool: cleanTool } : { phase };
  }
}

function safeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function safeCost(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * Accumulates non-overlapping Pi SDK token usage across all assistant messages
 * in a single turn, and tracks the last request's context occupancy.
 */
export class PiUsageAccumulator {
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private cacheCreationTokens = 0;
  private costUsd = 0;
  private hasCost = false;
  private lastContextTokens: number | null = null;

  record(usage?: PiUsage): void {
    if (!usage) return;
    const input = safeInt(usage.input);
    const output = safeInt(usage.output);
    const cacheRead = safeInt(usage.cacheRead);
    const cacheWrite = safeInt(usage.cacheWrite);

    this.inputTokens += input;
    this.outputTokens += output;
    this.cacheReadTokens += cacheRead;
    this.cacheCreationTokens += cacheWrite;

    const totalCost = safeCost(usage.cost?.total);
    if (totalCost !== null) {
      this.costUsd += totalCost;
      this.hasCost = true;
    }

    const totalTokens = safeInt(usage.totalTokens);
    const computedContext = input + cacheRead + cacheWrite + output;
    this.lastContextTokens = totalTokens > 0 ? totalTokens : computedContext > 0 ? computedContext : null;
  }

  snapshot(): {
    usage: UsageStats;
    contextTokens: number | null;
    contextTokensScope: ContextTokensScope;
  } {
    return {
      usage: {
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        cacheReadTokens: this.cacheReadTokens,
        ...(this.cacheCreationTokens > 0 ? { cacheCreationTokens: this.cacheCreationTokens } : {}),
        inputIncludesCache: false,
        costUsd: this.hasCost ? Number(this.costUsd.toFixed(8)) : null,
      },
      contextTokens: this.lastContextTokens,
      contextTokensScope: 'last-request',
    };
  }
}

function truncatePayload(value: string): string {
  if (value.length <= MAX_TOOL_PAYLOAD_CHARS) return value;
  return `${value.slice(0, MAX_TOOL_PAYLOAD_CHARS)}\n...[truncated]`;
}

export function formatToolInput(args: unknown): string {
  if (typeof args === 'string') return truncatePayload(args);
  try {
    return truncatePayload(JSON.stringify(args ?? {}));
  } catch {
    return truncatePayload(String(args));
  }
}

export function formatToolResultOutput(result: unknown): string {
  if (typeof result === 'string') return truncatePayload(result);
  if (result && typeof result === 'object') {
    const obj = result as { content?: unknown };
    if (Array.isArray(obj.content)) {
      const texts: string[] = [];
      for (const item of obj.content) {
        if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
          const t = (item as { text?: unknown }).text;
          if (typeof t === 'string') texts.push(t);
        }
      }
      if (texts.length > 0) {
        return truncatePayload(texts.join('\n'));
      }
    }
  }
  try {
    return truncatePayload(JSON.stringify(result ?? ''));
  } catch {
    return truncatePayload(String(result));
  }
}

export function extractAssistantText(message: AssistantMessageLike): string {
  if (!Array.isArray(message.content)) return '';
  const parts: string[] = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

/**
 * Diagnostics for the assistant message that closed the run. Used to tell a
 * genuine completion apart from a response cut short by the `maxTokens` cap.
 */
export interface FinalAssistantInfo {
  stopReason: StopReason;
  /** Output tokens of that single response (thinking + visible output). */
  outputTokens: number;
  toolCallCount: number;
  hasVisibleText: boolean;
}

function describeAssistantMessage(message: AssistantMessageLike): FinalAssistantInfo {
  const content = Array.isArray(message.content) ? message.content : [];
  let toolCallCount = 0;
  for (const block of content) {
    if (block && block.type === 'toolCall') toolCallCount += 1;
  }
  return {
    stopReason: message.stopReason,
    outputTokens: safeInt(message.usage?.output),
    toolCallCount,
    hasVisibleText: extractAssistantText(message).trim().length > 0,
  };
}

export interface TurnEventSnapshot {
  text: string;
  usage: UsageStats;
  contextTokens: number | null;
  contextTokensScope: ContextTokensScope;
  stopReason: StopReason | null;
  errorMessage: string | null;
  /** Last assistant message seen this run, or `null` when none was observed. */
  finalAssistant: FinalAssistantInfo | null;
}

export interface TurnEventMapper {
  handleEvent(event: AgentSessionEvent): void;
  getSnapshot(): TurnEventSnapshot;
}

export function createTurnEventMapper(options: {
  sessionId: string;
  emit: (event: HarnessEvent) => void;
  tracker?: ActivityTracker;
  now?: () => number;
}): TurnEventMapper {
  const { sessionId, emit } = options;
  const tracker = options.tracker ?? new ActivityTracker();
  const now = options.now ?? (() => Date.now());
  const usageAcc = new PiUsageAccumulator();

  let streamedText = '';
  let lastFinalText = '';
  let stopReason: StopReason | null = null;
  let errorMessage: string | null = null;
  let finalAssistant: FinalAssistantInfo | null = null;
  let activeToolName: string | undefined;

  const emitActivity = (phase: HarnessActivityPhase, tool?: string) => {
    const snap = tracker.observe(phase, tool, now());
    if (!snap) return;
    emit({
      type: 'activity',
      sessionId,
      phase: snap.phase,
      ...(snap.tool ? { tool: snap.tool } : {}),
    });
  };

  const handleEvent = (event: AgentSessionEvent): void => {
    switch (event.type) {
      case 'message_start': {
        const msg = event.message as { role?: string } | undefined;
        if (msg?.role === 'assistant') {
          activeToolName = undefined;
          emitActivity('starting');
        }
        break;
      }
      case 'message_update': {
        const sub = event.assistantMessageEvent;
        if (!sub) break;
        switch (sub.type) {
          case 'text_delta': {
            if (sub.delta) {
              streamedText += sub.delta;
              tracker.noteTextDelta(now());
              emit({
                type: 'assistant_delta',
                sessionId,
                text: sub.delta,
              });
            }
            break;
          }
          case 'thinking_start':
          case 'thinking_delta': {
            emitActivity('thinking');
            break;
          }
          case 'toolcall_start':
          case 'toolcall_delta': {
            const partialContent = sub.partial?.content;
            if (Array.isArray(partialContent) && partialContent[sub.contentIndex]?.type === 'toolCall') {
              const tc = partialContent[sub.contentIndex] as { name?: string };
              if (tc.name) activeToolName = tc.name;
            }
            emitActivity('tool_input', activeToolName);
            break;
          }
          case 'toolcall_end': {
            activeToolName = sub.toolCall?.name;
            break;
          }
          default:
            break;
        }
        break;
      }
      case 'message_end': {
        const msg = event.message as AssistantMessageLike | { role?: string } | undefined;
        if (msg && msg.role === 'assistant') {
          const assistant = msg as AssistantMessageLike;
          usageAcc.record(assistant.usage);
          const text = extractAssistantText(assistant);
          if (text) lastFinalText = text;
          stopReason = assistant.stopReason;
          finalAssistant = describeAssistantMessage(assistant);
          if (assistant.errorMessage) {
            errorMessage = assistant.errorMessage;
          }
        }
        break;
      }
      case 'agent_end': {
        // Fallback for a missed `message_end`: recover the run's final
        // assistant message from the agent's own message list.
        if (finalAssistant === null) {
          const messages = (event as { messages?: unknown }).messages;
          if (Array.isArray(messages)) {
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              const candidate = messages[i] as { role?: string } | undefined;
              if (candidate?.role !== 'assistant') continue;
              const assistant = candidate as AssistantMessageLike;
              if (assistant.stopReason) {
                stopReason = assistant.stopReason;
                finalAssistant = describeAssistantMessage(assistant);
              }
              break;
            }
          }
        }
        break;
      }
      case 'tool_execution_start': {
        activeToolName = event.toolName;
        emit({
          type: 'tool_call',
          sessionId,
          callId: event.toolCallId,
          tool: event.toolName,
          input: formatToolInput(event.args),
        });
        break;
      }
      case 'tool_execution_end': {
        emit({
          type: 'tool_result',
          sessionId,
          callId: event.toolCallId,
          output: formatToolResultOutput(event.result),
          isError: Boolean(event.isError),
        });
        break;
      }
      default:
        break;
    }
  };

  return {
    handleEvent,
    getSnapshot(): TurnEventSnapshot {
      const usageSnap = usageAcc.snapshot();
      return {
        text: streamedText || lastFinalText,
        usage: usageSnap.usage,
        contextTokens: usageSnap.contextTokens,
        contextTokensScope: usageSnap.contextTokensScope,
        stopReason,
        errorMessage,
        finalAssistant,
      };
    },
  };
}
