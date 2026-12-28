const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export interface CompactionLoopGuardOptions {
  /** Sliding window for counting compactions (ms). Defaults to 10 minutes. */
  windowMs?: number;
  /** Minimum compactions inside the window to trip. Defaults to 3. */
  maxCompactions?: number;
  /** Maximum average tool calls between the last two compactions. Defaults to 6. */
  minAvgToolsBetweenCompactions?: number;
}

export interface CompactionGuardResult {
  tripped: boolean;
  compactionCount: number;
  message: string;
}

const DEFAULT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_MAX_COMPACTIONS = 3;
const DEFAULT_MIN_AVG_TOOLS_BETWEEN_COMPACTIONS = 6;

export class CompactionLoopGuard {
  private readonly windowMs: number;
  private readonly maxCompactions: number;
  private readonly minAvgToolsBetween: number;

  /** Timestamps of all recorded auto-compactions (within + beyond window for history). */
  private compactionTimes: number[] = [];
  /** Timestamps of compactions kept in the sliding window. */
  private recentCompactions: number[] = [];
  /** Number of tool calls observed since the last compaction. */
  private toolsSinceLastCompaction = 0;
  /** Count of write-tool calls observed since the last compaction. */
  private writesSinceLastCompaction = 0;
  /** Tool-call counts between consecutive compactions: interval i is tools for compaction i+1. */
  private toolsBetweenCompactions: number[] = [];
  /** Write-flag counts between consecutive compactions. */
  private writesBetweenCompactions: number[] = [];

  constructor(options: CompactionLoopGuardOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxCompactions = options.maxCompactions ?? DEFAULT_MAX_COMPACTIONS;
    this.minAvgToolsBetween = options.minAvgToolsBetweenCompactions ?? DEFAULT_MIN_AVG_TOOLS_BETWEEN_COMPACTIONS;
  }

  recordToolUse(toolName: string): void {
    this.toolsSinceLastCompaction += 1;
    if (WRITE_TOOLS.has(toolName)) {
      this.writesSinceLastCompaction += 1;
    }
  }

  recordCompaction(nowMs: number = Date.now()): CompactionGuardResult {
    const hadPriorCompaction = this.compactionTimes.length > 0;
    this.compactionTimes.push(nowMs);
    this.recentCompactions.push(nowMs);
    this.pruneWindow(nowMs);

    // Record the interval between the previous compaction and this one.
    if (hadPriorCompaction) {
      this.toolsBetweenCompactions.push(this.toolsSinceLastCompaction);
      this.writesBetweenCompactions.push(this.writesSinceLastCompaction);
    }
    this.toolsSinceLastCompaction = 0;
    this.writesSinceLastCompaction = 0;

    const count = this.recentCompactions.length;
    if (count < this.maxCompactions) {
      return { tripped: false, compactionCount: count, message: '' };
    }

    const lastTwoToolCounts = this.toolsBetweenCompactions.slice(-2);
    const lastTwoWriteCounts = this.writesBetweenCompactions.slice(-2);

    const noWriteInLastTwo = lastTwoWriteCounts.every((n) => n === 0);
    const avgToolsLastTwo =
      lastTwoToolCounts.length > 0
        ? lastTwoToolCounts.reduce((a, b) => a + b, 0) / lastTwoToolCounts.length
        : 0;
    const fewToolsLastTwo = avgToolsLastTwo <= this.minAvgToolsBetween;

    if (noWriteInLastTwo || fewToolsLastTwo) {
      const message =
        `[COMPACTION_LOOP] 检测到短时间内连续自动压缩死循环（已压缩 ${count} 次），疑似 Anthropic 中转 usage 计数异常，已自动中止止损；建议在凭据中开启「兼容非标中转 Usage 计数」或切换原生 OpenAI 协议引擎。`;
      return { tripped: true, compactionCount: count, message };
    }

    return { tripped: false, compactionCount: count, message: '' };
  }

  private pruneWindow(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.recentCompactions.length > 0 && this.recentCompactions[0] < cutoff) {
      this.recentCompactions.shift();
    }
  }
}
