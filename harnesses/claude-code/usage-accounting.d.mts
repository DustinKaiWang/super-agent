export interface ClaudeUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ClaudeCostBaseline {
  providerSessionId: string | null;
  totalCostUsd: number;
}

export function extractClaudeUsage(usage: unknown): ClaudeUsageSnapshot;

export function reconcileClaudeCostUsd(
  baselineBySession: Map<string, ClaudeCostBaseline>,
  input: {
    sessionId: string;
    providerSessionId?: string | null;
    totalCostUsd?: number;
    costUsd?: number;
  },
): number | null;
