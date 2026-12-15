import type { DiffFile, Session } from '@super-agent/protocol';

export const DEFAULT_OPERATOR_COMPLETION_BATCH_MS = 5_000;

export interface OperatorCompletionReceipt {
  operatorId: string;
  title: string;
  nodeId: string;
  harnessId: string;
  modelId: string;
  branch: string;
  summary: string;
  changedFiles: Array<{ file: string; add: number; del: number }>;
}

type CompletionSessionInput = Pick<
  Session,
  'id' | 'title' | 'nodeId' | 'harnessId' | 'modelId' | 'branch' | 'summary'
>;

export function buildOperatorCompletionReceipt(
  session: CompletionSessionInput,
  diff: ReadonlyArray<Pick<DiffFile, 'file' | 'add' | 'del'>>,
): OperatorCompletionReceipt {
  return {
    operatorId: session.id,
    title: session.title,
    nodeId: session.nodeId,
    harnessId: session.harnessId,
    modelId: session.modelId,
    branch: session.branch,
    summary: session.summary ?? '',
    changedFiles: diff.map((entry) => ({ file: entry.file, add: entry.add, del: entry.del })),
  };
}

function formatChangedFiles(files: OperatorCompletionReceipt['changedFiles']): string {
  return files.length
    ? files.map((file) => `${file.file} (+${file.add}/-${file.del})`).join(', ')
    : '无文件变更';
}

function toSingleLineSummary(summary: string): string {
  return summary.replace(/\s+/g, ' ').trim() || '（无摘要）';
}

export function formatOperatorCompletionReceipts(receipts: OperatorCompletionReceipt[]): string {
  if (receipts.length === 1) {
    const receipt = receipts[0];
    return [
      '[系统事件 · Operator 完成回执]',
      `- Operator ID: ${receipt.operatorId}`,
      `- 任务标题: ${receipt.title}`,
      `- 运行节点/模型: ${receipt.nodeId} / ${receipt.harnessId} · ${receipt.modelId}`,
      `- 分支: ${receipt.branch}`,
      `- 摘要: ${toSingleLineSummary(receipt.summary)}`,
      `- 改动文件: ${formatChangedFiles(receipt.changedFiles)}`,
      '请调用 inspect_operator 复核细节（默认不返回 diff；如需 diff 请传 includeDiff: true），并决定下一步（打回修改、合入默认分支或向用户汇总进展）。',
    ].join('\n');
  }

  return [
    `[系统事件 · Operator 完成回执 · 本批 ${receipts.length} 只]`,
    ...receipts.flatMap((receipt, index) => [
      `${index + 1}. Operator ID: ${receipt.operatorId} | 标题: ${receipt.title}`,
      `   改动文件: ${formatChangedFiles(receipt.changedFiles)}`,
      `   摘要: ${toSingleLineSummary(receipt.summary)}`,
    ]),
    '请调用 inspect_operator 复核各 Operator 细节（默认不返回 diff；如需 diff 请传 includeDiff: true），并决定下一步。',
  ].join('\n');
}

export function hasOtherRunningOperator(
  sessions: ReadonlyArray<
    Pick<Session, 'id' | 'role' | 'status' | 'projectId' | 'parentSessionId'>
  >,
  target: { projectId: string; parentSessionId: string; excludeSessionId: string },
): boolean {
  return sessions.some(
    (session) =>
      session.id !== target.excludeSessionId &&
      session.role === 'operator' &&
      session.status === 'running' &&
      session.projectId === target.projectId &&
      session.parentSessionId === target.parentSessionId,
  );
}

interface CompletionBucket {
  projectId: string;
  receipts: OperatorCompletionReceipt[];
  timer: NodeJS.Timeout | null;
}

export interface OperatorCompletionBatcherOptions {
  windowMs?: number;
  onFlush: (commanderId: string, projectId: string, receipts: OperatorCompletionReceipt[]) => void;
}

/**
 * Coalesces normal Operator completion receipts per Commander. While sibling
 * Operators are still running, receipts are buffered for a short window; the
 * last running Operator (or window expiry) flushes one combined wakeup so no
 * receipt is ever dropped.
 */
export class OperatorCompletionBatcher {
  private readonly windowMs: number;
  private readonly onFlush: OperatorCompletionBatcherOptions['onFlush'];
  private readonly buckets = new Map<string, CompletionBucket>();

  constructor(options: OperatorCompletionBatcherOptions) {
    this.windowMs = options.windowMs ?? DEFAULT_OPERATOR_COMPLETION_BATCH_MS;
    this.onFlush = options.onFlush;
  }

  submit(
    commanderId: string,
    projectId: string,
    receipt: OperatorCompletionReceipt,
    hasOtherRunningOperators: boolean,
  ): void {
    if (!hasOtherRunningOperators) {
      const bucket = this.buckets.get(commanderId);
      if (bucket) {
        if (bucket.timer) clearTimeout(bucket.timer);
        this.buckets.delete(commanderId);
        this.onFlush(commanderId, bucket.projectId || projectId, [...bucket.receipts, receipt]);
      } else {
        this.onFlush(commanderId, projectId, [receipt]);
      }
      return;
    }

    let bucket = this.buckets.get(commanderId);
    if (!bucket) {
      bucket = { projectId, receipts: [], timer: null };
      this.buckets.set(commanderId, bucket);
    }
    bucket.receipts.push(receipt);
    if (!bucket.timer) {
      bucket.timer = setTimeout(() => {
        const current = this.buckets.get(commanderId);
        if (!current) return;
        if (current.timer) clearTimeout(current.timer);
        this.buckets.delete(commanderId);
        this.onFlush(commanderId, current.projectId, current.receipts);
      }, this.windowMs);
      bucket.timer.unref?.();
    }
  }

  flush(commanderId: string): void {
    const bucket = this.buckets.get(commanderId);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    this.buckets.delete(commanderId);
    if (bucket.receipts.length > 0) {
      this.onFlush(commanderId, bucket.projectId, bucket.receipts);
    }
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}
