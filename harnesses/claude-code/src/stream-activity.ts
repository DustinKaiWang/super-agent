import type { HarnessActivityPhase } from '@super-agent/protocol';

/** Default minimum interval between emitted `activity` events in the same phase. */
export const DEFAULT_ACTIVITY_THROTTLE_MS = 3_000;

export interface StreamActivitySnapshot {
  phase: HarnessActivityPhase;
  tool?: string;
}

/**
 * Tracks Claude Agent SDK `stream_event` progress and emits throttled
 * lightweight `activity` snapshots so the control plane watchdog stays armed
 * while a model is streaming thinking tokens or large tool arguments without
 * flooding WebSocket / DB or polluting assistant prose.
 */
export class StreamActivityTracker {
  private readonly throttleMs: number;
  private lastEmitAt: number | null = null;
  private lastPhase: HarnessActivityPhase | null = null;
  private lastTool: string | undefined;
  private activeToolName: string | undefined;

  constructor(options: { throttleMs?: number } = {}) {
    this.throttleMs =
      options.throttleMs !== undefined && options.throttleMs >= 0
        ? options.throttleMs
        : DEFAULT_ACTIVITY_THROTTLE_MS;
  }

  /**
   * Call whenever a non-empty `text_delta` is forwarded as `assistant_delta` so
   * we do not emit a redundant `activity` event right alongside it.
   */
  noteTextDelta(now: number = Date.now()): void {
    this.lastEmitAt = now;
    this.lastPhase = 'streaming';
    this.lastTool = undefined;
  }

  /**
   * Inspect one SDK `stream_event.event` payload.
   * Returns a snapshot when a throttled `activity` event should be emitted,
   * or `null` when the event is irrelevant or suppressed by throttling.
   */
  observeStreamEvent(
    event: Record<string, unknown>,
    now: number = Date.now(),
  ): StreamActivitySnapshot | null {
    const next = this.classifyEvent(event);
    if (!next) return null;

    const phaseChanged = next.phase !== this.lastPhase || next.tool !== this.lastTool;
    const elapsed = this.lastEmitAt === null ? Number.POSITIVE_INFINITY : now - this.lastEmitAt;

    if (!phaseChanged && elapsed < this.throttleMs) {
      return null;
    }

    this.lastEmitAt = now;
    this.lastPhase = next.phase;
    this.lastTool = next.tool;
    return next;
  }

  private classifyEvent(event: Record<string, unknown>): StreamActivitySnapshot | null {
    const type = event.type;
    if (type === 'message_start') {
      this.activeToolName = undefined;
      return { phase: 'starting' };
    }
    if (type === 'message_delta') {
      return { phase: this.lastPhase ?? 'streaming', ...(this.activeToolName ? { tool: this.activeToolName } : {}) };
    }
    if (type === 'content_block_start') {
      const block = event.content_block;
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking' || b.type === 'redacted_thinking') {
          this.activeToolName = undefined;
          return { phase: 'thinking' };
        }
        if (b.type === 'tool_use') {
          const toolName = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : undefined;
          this.activeToolName = toolName;
          return toolName ? { phase: 'tool_input', tool: toolName } : { phase: 'tool_input' };
        }
        if (b.type === 'text') {
          this.activeToolName = undefined;
          return { phase: 'streaming' };
        }
      }
      return null;
    }
    if (type === 'content_block_delta') {
      const delta = event.delta;
      if (delta && typeof delta === 'object') {
        const d = delta as Record<string, unknown>;
        if (d.type === 'thinking_delta' || d.type === 'signature_delta') {
          return { phase: 'thinking' };
        }
        if (d.type === 'input_json_delta') {
          return this.activeToolName
            ? { phase: 'tool_input', tool: this.activeToolName }
            : { phase: 'tool_input' };
        }
      }
      return null;
    }
    if (type === 'content_block_stop') {
      this.activeToolName = undefined;
      return null;
    }
    return null;
  }
}
