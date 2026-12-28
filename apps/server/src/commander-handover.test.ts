import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  HANDOVER_DEFAULT_MAX_SUMMARY_CHARS,
  HANDOVER_DEFAULT_TIMEOUT_MS,
  HandoverCacheStore,
  buildHandoffSummaryPrompt,
  buildHandoverPromptPrefix,
  buildObjectiveFactSkeleton,
  generateHandoffBrief,
  initHandoverSchema,
  resolveHandoffBrief,
  type GenerateHandoffBriefInput,
  type ObjectiveFactSkeletonInput,
} from './commander-handover.js';

/* ==================== A. 客观事实骨架 ==================== */

const BASE_FACTS: ObjectiveFactSkeletonInput = {
  projectName: '鹈鹕',
  workBranch: 'feat/commander-handover',
  defaultBranch: 'main',
  protectedBranch: true,
  routingPolicySummary: 'Commander 用 claude-opus-4-6；Operator 用 deepseek-v3，节点优先内网',
  operators: [
    {
      id: 'op_1',
      title: '接入交接缓存表',
      status: 'running',
      nodeId: 'node_a',
      modelId: 'deepseek-v3',
      branch: 'op-1-cache',
      summary: '已在 db 侧建表，正在补单测',
    },
    {
      id: 'op_2',
      title: '修复前端气泡',
      status: 'merged',
      nodeId: 'node_b',
      modelId: 'claude-sonnet-4-6',
      branch: 'op-2-bubble',
    },
  ],
};

test('buildObjectiveFactSkeleton renders project, branch, policy and operators', () => {
  const skeleton = buildObjectiveFactSkeleton(BASE_FACTS);

  assert.match(skeleton, /## 客观事实骨架（系统生成，与引擎无关）/);
  assert.match(skeleton, /- 项目：鹈鹕/);
  assert.match(skeleton, /- 当前工作分支：`feat\/commander-handover`（受保护分支：禁止直接推送 \/ 直接提交）/);
  assert.match(skeleton, /- 默认分支：`main`/);
  assert.match(skeleton, /- 调度策略摘要：Commander 用 claude-opus-4-6/);
  assert.match(skeleton, /### Operator 状态（在途 \/ 近期）/);
  assert.match(skeleton, /`op_1` ｜ 接入交接缓存表 ｜ 状态：running ｜ 节点：node_a ｜ 模型：deepseek-v3 ｜ 分支：`op-1-cache`/);
  assert.match(skeleton, /- 摘要：已在 db 侧建表，正在补单测/);
  assert.match(skeleton, /`op_2` ｜ 修复前端气泡 ｜ 状态：merged/);
  // 没有副作用时不出现防重区块。
  assert.doesNotMatch(skeleton, /本轮已落地操作/);
});

test('buildObjectiveFactSkeleton is byte-identical for identical input', () => {
  const withNow: ObjectiveFactSkeletonInput = { ...BASE_FACTS, now: '2024-05-01T00:00:00.000Z' };
  assert.equal(buildObjectiveFactSkeleton(withNow), buildObjectiveFactSkeleton(withNow));
  assert.match(buildObjectiveFactSkeleton(withNow), /- 生成时间：2024-05-01T00:00:00.000Z/);
});

test('buildObjectiveFactSkeleton emits the anti-duplication block for turn side effects', () => {
  const skeleton = buildObjectiveFactSkeleton({
    ...BASE_FACTS,
    turnSideEffects: [
      { tool: 'dispatch_operator', operatorId: 'op_3', summary: '后端补单测' },
      { tool: 'merge_operator_branch', operatorId: 'op_2', summary: '合并 op-2-bubble 到 main' },
      { tool: 'stop_operator', operatorId: 'op_1', summary: '用户要求暂停' },
    ],
  });

  const blockIndex = skeleton.indexOf('### 本轮已落地操作（严禁重复执行）');
  assert.ok(blockIndex > 0, 'expected the anti-duplication block');
  assert.match(skeleton, /- 已派发（`dispatch_operator`） Operator `op_3` — 后端补单测/);
  assert.match(skeleton, /- 已合并（`merge_operator_branch`） Operator `op_2` — 合并 op-2-bubble 到 main/);
  assert.match(skeleton, /- 已停止（`stop_operator`） Operator `op_1` — 用户要求暂停/);
  // 防重区块必须先于 Operator 列表出现（便于新引擎第一时间读到）。
  assert.ok(blockIndex < skeleton.indexOf('### Operator 状态'));
  // 空工具名被过滤，不会产生空条目。
  const filtered = buildObjectiveFactSkeleton({
    ...BASE_FACTS,
    turnSideEffects: [{ tool: '   ', operatorId: 'op_x' }],
  });
  assert.doesNotMatch(filtered, /本轮已落地操作/);
});

test('buildObjectiveFactSkeleton survives empty / sparse input', () => {
  const skeleton = buildObjectiveFactSkeleton({ projectName: '   ' });
  assert.match(skeleton, /- 项目：（未知项目）/);
  assert.match(skeleton, /- 当前工作分支：（未切分支）/);
  assert.match(skeleton, /- 调度策略摘要：（未配置）/);
  assert.match(skeleton, /- （当前无在途或近期 Operator）/);
  // 无保护状态字段时不追加保护说明。
  assert.doesNotMatch(skeleton, /受保护分支|非保护分支/);

  const unprotected = buildObjectiveFactSkeleton({ projectName: 'p', protectedBranch: false });
  assert.match(unprotected, /（非保护分支）/);
});

test('buildObjectiveFactSkeleton folds long routing policy and oversized operator lists', () => {
  const longPolicy = 'A'.repeat(5_000);
  const operators = Array.from({ length: 30 }, (_v, i) => ({
    id: `op_${i}`,
    title: `T${i}`,
    status: 'running',
  }));
  const skeleton = buildObjectiveFactSkeleton({
    projectName: 'p',
    routingPolicySummary: longPolicy,
    operators,
  });
  assert.ok(!skeleton.includes('A'.repeat(601)), 'policy must be truncated');
  assert.match(skeleton, /…其余 10 个 Operator 已省略/);
});

/* ==================== B. 交接摘要生成 ==================== */

const MESSAGES = [
  { role: 'user', text: '把交接缓存接进 Commander。' },
  { role: 'assistant', text: '已派发 op_1 去接缓存表，op_2 去修前端气泡。' },
  { role: 'user', text: '好，先别合并。' },
  { role: 'assistant', text: '明白，已把 op_1 的合并挂起。' },
];

function briefInput(overrides: Partial<GenerateHandoffBriefInput> = {}): GenerateHandoffBriefInput {
  return { facts: BASE_FACTS, recentMessages: MESSAGES, ...overrides };
}

test('generateHandoffBrief degrades to fallback when no summarize callback is provided', async () => {
  const brief = await generateHandoffBrief(briefInput());
  assert.equal(brief.mode, 'fallback');
  assert.equal(brief.fallbackReason, 'summarize_unavailable');
  assert.equal(brief.truncated, false);
  assert.equal(brief.messageCount, 4);
  assert.match(brief.summary, /- \[user\] 把交接缓存接进 Commander。/);
  assert.match(brief.summary, /- \[assistant\] 明白，已把 op_1 的合并挂起。/);
  assert.match(brief.objectiveFacts, /## 客观事实骨架/);
  assert.ok(brief.durationMs >= 0);
});

test('generateHandoffBrief uses the LLM summary and clips it to maxSummaryChars', async () => {
  let seenPrompt = '';
  const brief = await generateHandoffBrief(
    briefInput({
      maxSummaryChars: 120,
      timeoutMs: HANDOVER_DEFAULT_TIMEOUT_MS,
      summarize: async (prompt) => {
        seenPrompt = prompt;
        return '```\n' + '用户在推进交接缓存。'.repeat(40) + '\n```';
      },
    }),
  );

  assert.equal(brief.mode, 'llm');
  assert.equal(brief.fallbackReason, undefined);
  assert.equal(brief.truncated, true);
  assert.ok(brief.summary.length <= 120, `summary too long: ${brief.summary.length}`);
  assert.ok(brief.summary.endsWith('…'));
  assert.ok(!brief.summary.includes('```'), 'code fences must be stripped');
  // prompt 里必须带上客观事实骨架与最近对话，且不含工具定义（单轮无工具）。
  assert.match(seenPrompt, /=== 客观事实骨架 ===/);
  assert.match(seenPrompt, /## 客观事实骨架/);
  assert.match(seenPrompt, /把交接缓存接进 Commander/);
  assert.ok(seenPrompt.includes(`不超过 ${120} 个字符`));
});

test('generateHandoffBrief accepts short LLM summaries untouched', async () => {
  const brief = await generateHandoffBrief(
    briefInput({ summarize: async () => '  已派发 op_1 接缓存表；合并待用户确认。  ' }),
  );
  assert.equal(brief.mode, 'llm');
  assert.equal(brief.truncated, false);
  assert.equal(brief.summary, '已派发 op_1 接缓存表；合并待用户确认。');
});

test('generateHandoffBrief falls back on hard timeout and aborts the signal', async () => {
  let aborted = false;
  const brief = await generateHandoffBrief(
    briefInput({
      timeoutMs: 20,
      summarize: (_prompt, signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
          // 故意永远不 resolve：验证硬超时不会挂死，也不会产生未处理拒绝。
          void resolve;
        }),
    }),
  );

  assert.equal(brief.mode, 'fallback');
  assert.equal(brief.fallbackReason, 'timeout_20ms');
  assert.equal(aborted, true, 'the AbortSignal must be aborted on timeout');
  assert.match(brief.summary, /把交接缓存接进 Commander/);
  assert.match(brief.objectiveFacts, /op_1/);
});

test('generateHandoffBrief falls back when summarize throws or returns empty', async () => {
  const thrown = await generateHandoffBrief(
    briefInput({
      summarize: async () => {
        throw new Error('referee http 500\n  at somewhere');
      },
    }),
  );
  assert.equal(thrown.mode, 'fallback');
  assert.match(thrown.fallbackReason ?? '', /^summarize_failed: referee http 500/);
  assert.ok((thrown.fallbackReason ?? '').length < 200, 'fallback reason must be compacted');

  const empty = await generateHandoffBrief(briefInput({ summarize: async () => '   \n\n  ' }));
  assert.equal(empty.mode, 'fallback');
  assert.equal(empty.fallbackReason, 'empty_summary');
});

test('generateHandoffBrief truncates transcript per message and keeps only recent turns', async () => {
  const many = Array.from({ length: 20 }, (_v, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `turn-${i} ` + 'x'.repeat(1_000),
  }));
  const brief = await generateHandoffBrief(
    briefInput({ recentMessages: many, maxRecentMessages: 6, maxMessageChars: 60 }),
  );
  assert.equal(brief.mode, 'fallback');
  assert.equal(brief.messageCount, 6);
  const lines = brief.summary.split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /turn-14/);
  assert.match(lines[5], /turn-19/);
  for (const line of lines) assert.ok(line.length <= 80, `line too long: ${line.length}`);
});

test('generateHandoffBrief with empty history still produces a usable brief', async () => {
  const brief = await generateHandoffBrief({ facts: BASE_FACTS });
  assert.equal(brief.mode, 'fallback');
  assert.match(brief.summary, /无最近对话可节选/);
  assert.equal(brief.messageCount, 0);
});

test('buildHandoffSummaryPrompt flags the anti-duplication block requirement', () => {
  const prompt = buildHandoffSummaryPrompt({
    objectiveFacts: '## 客观事实骨架\n### 本轮已落地操作（严禁重复执行）\n- 已派发 op_3',
    messages: [{ role: 'user', text: '继续' }],
    maxSummaryChars: HANDOVER_DEFAULT_MAX_SUMMARY_CHARS,
  });
  assert.match(prompt, /不得重复执行/);
  assert.match(prompt, /禁止推测/);
  assert.match(prompt, /- \[user\] 继续/);
});

/* ==================== C. 交接指令块 ==================== */

test('buildHandoverPromptPrefix injects the standard context block', async () => {
  const brief = await generateHandoffBrief(
    briefInput({
      facts: {
        ...BASE_FACTS,
        turnSideEffects: [{ tool: 'dispatch_operator', operatorId: 'op_3', summary: '后端补单测' }],
      },
      summarize: async () => '已完成交接，op_1 在途，op_3 刚派发不得重复派发。',
    }),
  );

  const prefix = buildHandoverPromptPrefix(brief);
  assert.match(prefix, /## 跨引擎自动交接上下文/);
  assert.match(prefix, /### 交接摘要（来源：快速模型摘要）/);
  assert.match(prefix, /已完成交接，op_1 在途，op_3 刚派发不得重复派发。/);
  assert.match(prefix, /### 本轮已落地操作（严禁重复执行）/);
  assert.match(prefix, /- 已派发（`dispatch_operator`） Operator `op_3`/);
  assert.match(prefix, /### 交接纪律/);
  assert.match(prefix, /禁止重复派单、重复合并、重复停止/);

  const degraded = await generateHandoffBrief(
    briefInput({ timeoutMs: 10, summarize: () => new Promise<string>(() => {}) }),
  );
  const degradedPrefix = buildHandoverPromptPrefix(degraded);
  assert.match(degradedPrefix, /### 交接摘要（来源：确定性降级节选（timeout_10ms））/);
});

/* ==================== D. 增量缓存 ==================== */

function freshDb(): DatabaseSync {
  return new DatabaseSync(':memory:');
}

test('initHandoverSchema is idempotent and creates the cache table', () => {
  const db = freshDb();
  initHandoverSchema(db);
  initHandoverSchema(db);
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'commander_handover_cache'")
    .get() as { name: string } | undefined;
  assert.equal(row?.name, 'commander_handover_cache');
  db.close();
});

test('HandoverCacheStore saves, reads back and overwrites entries', () => {
  const db = freshDb();
  const store = new HandoverCacheStore(db, () => '2024-05-01T00:00:00.000Z');

  assert.equal(store.getCache('sess_1'), null);
  assert.equal(store.isCacheFresh('sess_1', 'msg_1'), false);

  const saved = store.saveCache({
    sessionId: 'sess_1',
    summary: '第一版摘要',
    lastMessageId: 'msg_1',
    sourceHarnessId: 'claude-code',
  });
  assert.equal(saved.updatedAt, '2024-05-01T00:00:00.000Z');

  const read = store.getCache('sess_1');
  assert.deepEqual(read, {
    sessionId: 'sess_1',
    summary: '第一版摘要',
    lastMessageId: 'msg_1',
    sourceHarnessId: 'claude-code',
    updatedAt: '2024-05-01T00:00:00.000Z',
  });

  store.saveCache({
    sessionId: 'sess_1',
    summary: '第二版摘要',
    lastMessageId: 'msg_2',
    sourceHarnessId: 'codex-cli',
    updatedAt: '2024-05-02T00:00:00.000Z',
  });
  const updated = store.getCache('sess_1');
  assert.equal(updated?.summary, '第二版摘要');
  assert.equal(updated?.lastMessageId, 'msg_2');
  assert.equal(updated?.sourceHarnessId, 'codex-cli');
  assert.equal(updated?.updatedAt, '2024-05-02T00:00:00.000Z');

  store.deleteCache('sess_1');
  assert.equal(store.getCache('sess_1'), null);
  db.close();
});

test('HandoverCacheStore.isCacheFresh only reuses cache when the message pointer is unchanged', () => {
  const db = freshDb();
  const store = new HandoverCacheStore(db);
  store.saveCache({ sessionId: 'sess_1', summary: '摘要', lastMessageId: 'msg_1' });

  assert.equal(store.isCacheFresh('sess_1', 'msg_1'), true);
  assert.equal(store.isCacheFresh('sess_1', 'msg_2'), false);
  // 未提供最新消息 ID 时，只要缓存存在即视为可用。
  assert.equal(store.isCacheFresh('sess_1'), true);
  assert.equal(store.isCacheFresh('sess_1', '   '), true);
  assert.equal(store.isCacheFresh('sess_404', 'msg_1'), false);

  // 缓存里没有 last_message_id 时，带最新消息 ID 的查询不算新鲜。
  store.saveCache({ sessionId: 'sess_2', summary: '摘要' });
  assert.equal(store.isCacheFresh('sess_2', 'msg_1'), false);
  assert.equal(store.isCacheFresh('sess_2'), true);
  db.close();
});

test('resolveHandoffBrief reuses a fresh cache without calling the summarizer', async () => {
  const db = freshDb();
  const store = new HandoverCacheStore(db);
  let calls = 0;
  const summarize = async (): Promise<string> => {
    calls += 1;
    return `第 ${calls} 次摘要：op_1 在途`;
  };

  const first = await resolveHandoffBrief({
    store,
    sessionId: 'sess_1',
    latestMessageId: 'msg_1',
    sourceHarnessId: 'claude-code',
    generate: () => generateHandoffBrief(briefInput({ summarize })),
  });
  assert.equal(first.cached, false);
  assert.equal(first.brief.mode, 'llm');
  assert.equal(calls, 1);
  assert.equal(store.getCache('sess_1')?.lastMessageId, 'msg_1');
  assert.equal(store.getCache('sess_1')?.sourceHarnessId, 'claude-code');

  // 同一消息指针：秒级复用缓存，快模型调用次数不变。
  const hits: string[] = [];
  const second = await resolveHandoffBrief({
    store,
    sessionId: 'sess_1',
    latestMessageId: 'msg_1',
    generate: () => generateHandoffBrief(briefInput({ summarize })),
    onCacheHit: (entry) => hits.push(entry.summary),
  });
  assert.equal(second.cached, true);
  assert.equal(second.brief.fallbackReason, 'cache_hit');
  assert.equal(second.brief.summary, '第 1 次摘要：op_1 在途');
  assert.equal(second.brief.durationMs, 0);
  assert.equal(calls, 1);
  assert.deepEqual(hits, ['第 1 次摘要：op_1 在途']);

  // 新消息到达：缓存失效，重新生成并回写。
  const third = await resolveHandoffBrief({
    store,
    sessionId: 'sess_1',
    latestMessageId: 'msg_2',
    generate: () => generateHandoffBrief(briefInput({ summarize })),
  });
  assert.equal(third.cached, false);
  assert.equal(calls, 2);
  assert.equal(store.getCache('sess_1')?.lastMessageId, 'msg_2');
  assert.equal(store.getCache('sess_1')?.summary, '第 2 次摘要：op_1 在途');
  db.close();
});
