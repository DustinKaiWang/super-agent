import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HandoverCacheStore } from './commander-handover.js';
import { CommanderFailoverController } from './commander-failover.js';
import {
  COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS,
  CommanderHandoverAbortedError,
  CommanderResilienceManager,
  FAST_SUMMARY_DEFAULT_MAX_TOKENS,
  createFastModelSummarizer,
  normalizeCommanderFailoverConfig,
  sanitizeFastModelError,
  type CommanderFailoverStatusEvent,
  type CommanderHandoverStatusEvent,
  type FastModelProtocol,
} from './commander-resilience.js';

/* ============================================================
   测试替身
   ============================================================ */

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal | undefined;
}

type FetchImpl = typeof fetch;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetch(responder: (req: RecordedRequest) => Response | Promise<Response>) {
  const calls: RecordedRequest[] = [];
  const impl: FetchImpl = async (input, init) => {
    const headers: Record<string, string> = {};
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = String(value);
    const request: RecordedRequest = {
      url: String(input),
      headers,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      signal: init?.signal ?? undefined,
    };
    calls.push(request);
    return responder(request);
  };
  return { impl, calls };
}

/** 让出事件循环若干轮（等待监听器 / 微任务落定）。 */
function tick(times = 2): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => undefined);
  return chain;
}

/* ============================================================
   A. createFastModelSummarizer
   ============================================================ */

test('createFastModelSummarizer: anthropic 单轮无工具调用并抽取 text 块', async () => {
  const { impl, calls } = makeFetch(() =>
    jsonResponse({
      content: [
        { type: 'thinking', thinking: '内部推理不应进入摘要' },
        { type: 'text', text: '已派发 op_1，分支 op-1-cache 待合并。' },
      ],
    }),
  );

  const summarize = createFastModelSummarizer({
    protocol: 'anthropic',
    baseUrl: 'https://api.example.com/',
    apiKey: 'sk-ant-abcdefghijklmnop',
    model: 'claude-haiku-4-5',
    fetchImpl: impl,
  });

  const signal = new AbortController().signal;
  const output = await summarize('请摘要本轮交接', signal);

  assert.equal(output, '已派发 op_1，分支 op-1-cache 待合并。');
  assert.equal(calls.length, 1);

  const req = calls[0];
  assert.equal(req.url, 'https://api.example.com/v1/messages');
  assert.equal(req.headers['x-api-key'], 'sk-ant-abcdefghijklmnop');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers.authorization, undefined);

  // 无工具调用：绝不出现 tools / tool_choice / functions。
  assert.equal('tools' in req.body, false);
  assert.equal('tool_choice' in req.body, false);
  assert.equal('functions' in req.body, false);
  assert.equal('stream' in req.body && req.body.stream, false);

  assert.equal(req.body.model, 'claude-haiku-4-5');
  assert.equal(req.body.max_tokens, FAST_SUMMARY_DEFAULT_MAX_TOKENS);
  assert.equal(req.body.temperature, undefined);
  assert.deepEqual(req.body.messages, [{ role: 'user', content: '请摘要本轮交接' }]);
  assert.equal(req.signal, signal, 'AbortSignal 必须透传给 fetch');
});

test('createFastModelSummarizer: openai-chat 走 Bearer 与 choices[0].message.content', async () => {
  const { impl, calls } = makeFetch(() =>
    jsonResponse({ choices: [{ message: { role: 'assistant', content: ' 摘要正文 ' } }] }),
  );

  const summarize = createFastModelSummarizer({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-proj-abcdefghijklmnop',
    model: 'gpt-4o-mini',
    maxTokens: 999_999, // 夹紧到 4096
    temperature: 0.2,
    customHeaders: 'X-Trace-Id: t-1\nX-Empty:\nbad-line',
    fetchImpl: impl,
  });

  const output = await summarize('摘要', new AbortController().signal);

  assert.equal(output, '摘要正文');
  const req = calls[0];
  // 基地址已带 /v1 → 不再重复追加。
  assert.equal(req.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-proj-abcdefghijklmnop');
  assert.equal(req.headers['x-api-key'], undefined);
  assert.equal(req.headers['x-trace-id'], 't-1');
  assert.equal('X-Empty' in req.headers, false);
  assert.equal('tools' in req.body, false);
  assert.equal('tool_choice' in req.body, false);
  assert.equal(req.body.max_tokens, 4_096);
  assert.equal(req.body.temperature, 0.2);
});

test('createFastModelSummarizer: openai-responses 走 /v1/responses 与 output_text', async () => {
  const { impl, calls } = makeFetch(() =>
    jsonResponse({ output_text: '响应协议摘要', output: [{ content: [{ text: '被忽略' }] }] }),
  );

  const summarize = createFastModelSummarizer({
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-resp-abcdefghijklmnop',
    model: 'gpt-5-mini',
    maxTokens: 1, // 夹紧到 64
    fetchImpl: impl,
  });

  const output = await summarize('摘要', new AbortController().signal);

  assert.equal(output, '响应协议摘要');
  const req = calls[0];
  assert.equal(req.url, 'https://api.example.com/v1/responses');
  assert.equal(req.body.max_output_tokens, 64);
  assert.equal(req.body.input, '摘要');
  assert.equal('messages' in req.body, false);
  assert.equal('tools' in req.body, false);
  assert.equal('tool_choice' in req.body, false);
});

test('createFastModelSummarizer: openai-responses 回退拼接 output[].content[].text', async () => {
  const { impl } = makeFetch(() =>
    jsonResponse({ output: [{ content: [{ text: '片段 A' }, { text: '片段 B' }] }] }),
  );

  const summarize = createFastModelSummarizer({
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-resp-abcdefghijklmnop',
    model: 'gpt-5-mini',
    fetchImpl: impl,
  });

  assert.equal(await summarize('摘要', new AbortController().signal), '片段 A片段 B');
});

test('createFastModelSummarizer: 空正文返回空串（交由上层记为 empty_summary 降级）', async () => {
  const { impl } = makeFetch(() => jsonResponse({ choices: [{ message: { content: '   ' } }] }));

  const summarize = createFastModelSummarizer({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-proj-abcdefghijklmnop',
    model: 'gpt-4o-mini',
    fetchImpl: impl,
  });

  assert.equal(await summarize('摘要', new AbortController().signal), '');
});

test('createFastModelSummarizer: 缺少配置时抛错且不发起请求', async () => {
  const { impl, calls } = makeFetch(() => jsonResponse({}));
  const base = {
    protocol: 'openai-chat' as FastModelProtocol,
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-proj-abcdefghijklmnop',
    model: 'gpt-4o-mini',
    fetchImpl: impl,
  };

  await assert.rejects(() => createFastModelSummarizer({ ...base, apiKey: '  ' })('p', new AbortController().signal), /未配置 API Key/);
  await assert.rejects(() => createFastModelSummarizer({ ...base, model: '' })('p', new AbortController().signal), /未配置模型 ID/);
  await assert.rejects(() => createFastModelSummarizer({ ...base, baseUrl: '' })('p', new AbortController().signal), /未配置 Base URL/);
  await assert.rejects(
    () => createFastModelSummarizer({ ...base, protocol: 'grpc' as FastModelProtocol })('p', new AbortController().signal),
    /不支持的协议/,
  );
  await assert.rejects(() => createFastModelSummarizer(base)('   ', new AbortController().signal), /摘要 prompt 为空/);

  assert.equal(calls.length, 0);
});

test('createFastModelSummarizer: AbortSignal 中止会中断请求（不产生未处理拒绝）', async () => {
  let observedSignal: AbortSignal | undefined;
  const impl: FetchImpl = (_input, init) => {
    observedSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('请求被中止')), { once: true });
    });
  };

  const summarize = createFastModelSummarizer({
    protocol: 'anthropic',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-ant-abcdefghijklmnop',
    model: 'claude-haiku-4-5',
    fetchImpl: impl,
  });

  const controller = new AbortController();
  const pending = summarize('摘要', controller.signal);
  await tick();
  controller.abort();

  await assert.rejects(pending, /fast-model 摘要失败（anthropic）/);
  assert.equal(observedSignal?.aborted, true);
});

test('createFastModelSummarizer: 发起前已中止的 signal 直接抛错且不发起请求', async () => {
  const { impl, calls } = makeFetch(() => jsonResponse({}));
  const summarize = createFastModelSummarizer({
    protocol: 'anthropic',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-ant-abcdefghijklmnop',
    model: 'claude-haiku-4-5',
    fetchImpl: impl,
  });

  const controller = new AbortController();
  controller.abort();

  await assert.rejects(summarize('摘要', controller.signal), /摘要请求在发起前已被中止/);
  assert.equal(calls.length, 0);
});

test('createFastModelSummarizer: 错误脱敏，绝不泄露 apiKey', async () => {
  const apiKey = 'sk-ant-super-secret-value-1234';
  const { impl } = makeFetch(
    () =>
      new Response(`invalid request: x-api-key: ${apiKey} rejected; header Authorization: Bearer ${apiKey}`, {
        status: 401,
      }),
  );

  const summarize = createFastModelSummarizer({
    protocol: 'anthropic',
    baseUrl: 'https://api.example.com',
    apiKey,
    model: 'claude-haiku-4-5',
    fetchImpl: impl,
  });

  await assert.rejects(
    () => summarize('摘要', new AbortController().signal),
    (error: unknown) => {
      const message = (error as Error).message;
      assert.match(message, /fast-model 摘要失败（anthropic）/);
      assert.match(message, /HTTP 401/);
      assert.equal(message.includes(apiKey), false, '错误文本绝不能包含明文 apiKey');
      assert.equal(message.includes('super-secret-value'), false, '敏感片段必须被掩码');
      assert.equal(message.includes('\n'), false, '错误文本必须单行化');
      // 不挂 cause 链，避免原始错误再次泄漏。
      assert.equal((error as Error).cause, undefined);
      return true;
    },
  );
});

test('createFastModelSummarizer: fetch 抛出的原始错误同样被脱敏', async () => {
  const apiKey = 'sk-proj-leaky-key-abcdefgh';
  const impl: FetchImpl = () => {
    throw new Error(`upstream refused for key ${apiKey} (Bearer ${apiKey})`);
  };

  const summarize = createFastModelSummarizer({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com',
    apiKey,
    model: 'gpt-4o-mini',
    fetchImpl: impl,
  });

  await assert.rejects(
    () => summarize('摘要', new AbortController().signal),
    (error: unknown) => {
      const message = (error as Error).message;
      assert.equal(message.includes(apiKey), false);
      assert.equal(message.includes('leaky-key'), false);
      assert.match(message, /fast-model 摘要失败（openai-chat）/);
      return true;
    },
  );
});

test('createFastModelSummarizer: 非 JSON 响应体报错', async () => {
  const impl: FetchImpl = async () => new Response('not-json', { status: 200 });

  const summarize = createFastModelSummarizer({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-proj-abcdefghijklmnop',
    model: 'gpt-4o-mini',
    fetchImpl: impl,
  });

  await assert.rejects(() => summarize('摘要', new AbortController().signal), /响应不是合法 JSON/);
});

test('sanitizeFastModelError: 掩码明文 key、sk-* 前缀、Bearer 与 x-api-key', () => {
  const raw =
    'failed with sk-abcdefghijklmnop \n Authorization: Bearer abcdefghijklmnop.qrs  api_key=opaque-token';
  const safe = sanitizeFastModelError(raw, 'plain-secret-value');

  assert.equal(safe.includes('sk-abcdefghijklmnop'), false);
  assert.equal(safe.includes('abcdefghijklmnop.qrs'), false);
  assert.equal(safe.includes('opaque-token'), false);
  assert.equal(safe.includes('\n'), false);

  const withPlain = sanitizeFastModelError('rejected plain-secret-value here', 'plain-secret-value');
  assert.equal(withPlain.includes('plain-secret-value'), false);
  assert.match(withPlain, /plai••••alue/);
  assert.match(withPlain, /rejected .* here/);

  // 超长文本被截断到 240 字符内。
  const long = sanitizeFastModelError('x'.repeat(1_000), '');
  assert.equal(long.length, 240);
  assert.ok(long.endsWith('…'));
});

/* ============================================================
   B. normalizeCommanderFailoverConfig
   ============================================================ */

test('normalizeCommanderFailoverConfig: 缺省值', () => {
  // 运行态已屏蔽备用引擎 / 备选路由自动切流：默认配置不再启用故障转移。
  assert.deepEqual(normalizeCommanderFailoverConfig(undefined), {
    enabled: false,
    autoHandoverOnSwitch: true,
    handoverTimeoutMs: COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS,
    chain: [],
    summarizerCredentialId: null,
    summarizerModelId: null,
  });
  assert.equal(COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS, 9_000);
  assert.deepEqual(normalizeCommanderFailoverConfig(null), normalizeCommanderFailoverConfig(undefined));
  assert.deepEqual(normalizeCommanderFailoverConfig('nonsense'), normalizeCommanderFailoverConfig(undefined));
});

test('normalizeCommanderFailoverConfig: 布尔值只接受布尔，脏值回退默认', () => {
  const normalized = normalizeCommanderFailoverConfig({
    enabled: 'yes',
    autoHandoverOnSwitch: 0,
  });
  assert.equal(normalized.enabled, false, '脏值回退到默认（关闭）');
  assert.equal(normalized.autoHandoverOnSwitch, true);
  // 显式 true 仍被保留（DB 字段 / API 向后兼容），只是不再是默认值。
  assert.equal(normalizeCommanderFailoverConfig({ enabled: true }).enabled, true);

  const off = normalizeCommanderFailoverConfig({ enabled: false, autoHandoverOnSwitch: false });
  assert.equal(off.enabled, false);
  assert.equal(off.autoHandoverOnSwitch, false);
});

test('normalizeCommanderFailoverConfig: 超时夹紧到 2000–30000 并截断小数', () => {
  assert.equal(normalizeCommanderFailoverConfig({ handoverTimeoutMs: 1 }).handoverTimeoutMs, 2_000);
  assert.equal(normalizeCommanderFailoverConfig({ handoverTimeoutMs: -5 }).handoverTimeoutMs, 2_000);
  assert.equal(normalizeCommanderFailoverConfig({ handoverTimeoutMs: 999_999 }).handoverTimeoutMs, 30_000);
  assert.equal(normalizeCommanderFailoverConfig({ handoverTimeoutMs: 12_345.99 }).handoverTimeoutMs, 12_345);
  assert.equal(
    normalizeCommanderFailoverConfig({ handoverTimeoutMs: Number.NaN }).handoverTimeoutMs,
    COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS,
  );
  assert.equal(
    normalizeCommanderFailoverConfig({ handoverTimeoutMs: '5000' }).handoverTimeoutMs,
    COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS,
  );
});

test('normalizeCommanderFailoverConfig: chain 丢弃非法条目、按 harnessId 去重保序', () => {
  const normalized = normalizeCommanderFailoverConfig({
    chain: [
      { harnessId: ' codex ', modelId: 'gpt-5', nodeId: 'node_a' },
      { harnessId: 'codex', modelId: 'ignored-dup' },
      { harnessId: '   ' },
      null,
      'not-an-object',
      { harnessId: 'claude', modelId: '   ', nodeId: '' },
      { harnessId: 'gemini' },
    ],
  });

  assert.deepEqual(normalized.chain, [
    { harnessId: 'codex', modelId: 'gpt-5', nodeId: 'node_a' },
    { harnessId: 'claude' },
    { harnessId: 'gemini' },
  ]);
  // 去重后顺序即首次出现顺序。
  assert.deepEqual(
    normalized.chain.map((entry) => entry.harnessId),
    ['codex', 'claude', 'gemini'],
  );
});

test('normalizeCommanderFailoverConfig: summarizer 字段空白归一化为 null', () => {
  assert.equal(normalizeCommanderFailoverConfig({ summarizerCredentialId: '  ' }).summarizerCredentialId, null);
  assert.equal(normalizeCommanderFailoverConfig({ summarizerModelId: 42 }).summarizerModelId, null);
  const filled = normalizeCommanderFailoverConfig({
    summarizerCredentialId: ' cred_fast ',
    summarizerModelId: 'claude-haiku-4-5',
  });
  assert.equal(filled.summarizerCredentialId, 'cred_fast');
  assert.equal(filled.summarizerModelId, 'claude-haiku-4-5');
});

/* ============================================================
   C. CommanderResilienceManager
   ============================================================ */

const FACTS = {
  projectName: '鹈鹕',
  workBranch: 'feat/commander-resilience',
  defaultBranch: 'main',
  protectedBranch: true,
  now: '2026-02-01T00:00:00.000Z',
} as const;

const MESSAGES = [
  { role: 'user', text: '给 op_1 派单，让它修交接缓存' },
  { role: 'assistant', text: '已派发 op_1，正在等待其回报' },
];

function freshCache(): { db: DatabaseSync; store: HandoverCacheStore } {
  const db = new DatabaseSync(':memory:');
  return { db, store: new HandoverCacheStore(db, () => '2026-02-01T00:00:00.000Z') };
}

function makeController(): CommanderFailoverController {
  return new CommanderFailoverController({
    primaryHarnessId: 'claude',
    currentCredentialId: 'cred_a',
    harnessChain: [
      { harnessId: 'claude', credentials: ['cred_a', 'cred_b'] },
      { harnessId: 'codex', credentials: ['cred_x'], modelId: 'gpt-5' },
      { harnessId: 'gemini', credentials: ['cred_g'], available: false },
    ],
    maxL1Attempts: 1,
    maxL2Attempts: 1,
    now: () => '2026-02-01T00:00:00.000Z',
  });
}

test('prepareHandover: 生成注入用 Markdown，并注入 TurnSideEffectsTracker 防重区块', async () => {
  const handoverEvents: CommanderHandoverStatusEvent[] = [];
  const manager = new CommanderResilienceManager({
    onEvent: (event) => handoverEvents.push(event),
    now: () => 1_000,
    isoNow: () => '2026-02-01T00:00:00.000Z',
  });

  // 非副作用工具不入库；副作用工具入库。
  assert.equal(manager.recordSideEffect('sess_1', { tool: 'read_file', summary: '不该被记录' }), false);
  assert.equal(
    manager.recordSideEffect('sess_1', {
      tool: 'dispatch_operator',
      operatorId: 'op_1',
      summary: '修复交接缓存',
    }),
    true,
  );
  assert.equal(
    manager.recordSideEffect('sess_1', {
      tool: 'merge_operator_branch',
      operatorId: 'op_1',
      branch: 'op-1-cache',
    }),
    true,
  );
  assert.equal(manager.listSideEffects('sess_1').length, 2);

  const prepared = await manager.prepareHandover({
    sessionId: 'sess_1',
    projectId: 'proj_1',
    reason: 'manual_switch',
    fromHarnessId: 'claude',
    fromHarnessName: 'Claude Code',
    toHarnessId: 'codex',
    toHarnessName: 'Codex CLI',
    facts: FACTS,
    recentMessages: MESSAGES,
    summarize: async () => '已派发 op_1；分支 op-1-cache 待合并。',
  });

  // 全链路成功 → LLM 模式，不算降级。
  assert.equal(prepared.brief.mode, 'llm');
  assert.equal(prepared.brief.fallbackReason, undefined);
  assert.equal(prepared.usedFallback, false);
  assert.equal(prepared.cached, false);

  // 注入给新引擎的首轮上下文：摘要 + 客观事实骨架（含副作用防重区块）+ 交接纪律。
  assert.match(prepared.briefMarkdown, /## 跨引擎自动交接上下文/);
  assert.match(prepared.briefMarkdown, /已派发 op_1；分支 op-1-cache 待合并。/);
  assert.match(prepared.briefMarkdown, /## 客观事实骨架/);
  assert.match(prepared.briefMarkdown, /本轮已落地操作（严禁重复执行）/);
  assert.match(prepared.briefMarkdown, /dispatch_operator/);
  assert.match(prepared.briefMarkdown, /merge_operator_branch/);
  assert.match(prepared.briefMarkdown, /op_1/);
  assert.match(prepared.briefMarkdown, /op-1-cache/);
  assert.match(prepared.briefMarkdown, /### 交接纪律/);
  // 非副作用工具不得出现在骨架里。
  assert.equal(prepared.briefMarkdown.includes('read_file'), false);

  // 时间线分割线载荷。
  assert.deepEqual(prepared.dividerPayload, {
    kind: 'commander_handover',
    fromHarnessName: 'Claude Code',
    toHarnessName: 'Codex CLI',
    reason: 'manual_switch',
    usedFallback: false,
    briefMarkdown: prepared.briefMarkdown,
    createdAt: '2026-02-01T00:00:00.000Z',
  });

  // 状态事件：running → completed。
  assert.deepEqual(
    handoverEvents.map((event) => event.state),
    ['running', 'completed'],
  );
  assert.equal(handoverEvents[0].fromHarnessId, 'claude');
  assert.equal(handoverEvents[0].toHarnessId, 'codex');
  assert.equal(handoverEvents[0].reason, 'manual_switch');
  assert.equal(handoverEvents[0].projectId, 'proj_1');
  assert.equal(handoverEvents[0].durationMs, undefined);
  assert.equal(handoverEvents[1].usedFallback, false);
  assert.equal(handoverEvents[1].durationMs, 0);
  assert.equal(handoverEvents[1].startedAt, handoverEvents[0].startedAt);
  assert.equal(manager.hasActiveHandover('sess_1'), false);
});

test('prepareHandover: 无 summarize 时走确定性降级（usedFallback=true）', async () => {
  const events: CommanderHandoverStatusEvent[] = [];
  const manager = new CommanderResilienceManager({ onEvent: (event) => events.push(event) });

  const prepared = await manager.prepareHandover({
    sessionId: 'sess_no_llm',
    reason: 'manual_switch',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
  });

  assert.equal(prepared.brief.mode, 'fallback');
  assert.equal(prepared.brief.fallbackReason, 'summarize_unavailable');
  assert.equal(prepared.usedFallback, true);
  assert.equal(prepared.cached, false);
  // 降级仍给出可用的对话节选 + 骨架。
  assert.match(prepared.briefMarkdown, /确定性降级节选（summarize_unavailable）/);
  assert.match(prepared.briefMarkdown, /\[user\] 给 op_1 派单/);
  assert.match(prepared.briefMarkdown, /## 客观事实骨架/);
  assert.equal(events.at(-1)?.usedFallback, true);
});

test('prepareHandover: 摘要超时硬中止并降级，且降级结果不写入缓存', async () => {
  const { store } = freshCache();
  const events: CommanderHandoverStatusEvent[] = [];
  const manager = new CommanderResilienceManager({ handoverCache: store, onEvent: (event) => events.push(event) });

  let sawAbort = false;
  const prepared = await manager.prepareHandover({
    sessionId: 'sess_timeout',
    reason: 'failover',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
    latestMessageId: 'msg_9',
    timeoutMs: 30,
    summarize: (_prompt, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            sawAbort = true;
            reject(new Error('请求被中止'));
          },
          { once: true },
        );
      }),
  });

  assert.equal(sawAbort, true, '硬超时必须 abort 传入的 signal');
  assert.equal(prepared.brief.mode, 'fallback');
  assert.equal(prepared.brief.fallbackReason, 'timeout_30ms');
  assert.equal(prepared.usedFallback, true);
  assert.equal(prepared.cached, false);
  assert.match(prepared.briefMarkdown, /确定性降级节选（timeout_30ms）/);
  assert.equal(events.at(-1)?.state, 'completed');
  assert.equal(events.at(-1)?.usedFallback, true);
  // 关键：降级结果不得污染缓存。
  assert.equal(store.getCache('sess_timeout'), null);
});

test('prepareHandover: 摘要抛错 / 空输出降级后不写缓存，随后成功的 LLM 结果才回写并可复用', async () => {
  const { store } = freshCache();
  const manager = new CommanderResilienceManager({ handoverCache: store });
  const base = {
    sessionId: 'sess_cache',
    reason: 'manual_switch' as const,
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
    latestMessageId: 'msg_1',
  };

  // ① 抛错 → 降级，不写缓存。
  const failed = await manager.prepareHandover({
    ...base,
    summarize: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(failed.brief.mode, 'fallback');
  assert.match(String(failed.brief.fallbackReason), /^summarize_failed: boom$/);
  assert.equal(store.getCache('sess_cache'), null);

  // ② 空输出 → 降级，不写缓存。
  const empty = await manager.prepareHandover({ ...base, summarize: async () => '   \n  ' });
  assert.equal(empty.brief.mode, 'fallback');
  assert.equal(empty.brief.fallbackReason, 'empty_summary');
  assert.equal(store.getCache('sess_cache'), null);

  // ③ 成功 → LLM 结果回写缓存。
  let calls = 0;
  const ok = await manager.prepareHandover({
    ...base,
    summarize: async () => {
      calls += 1;
      return '最终摘要：op_1 已派发。';
    },
  });
  assert.equal(ok.brief.mode, 'llm');
  assert.equal(calls, 1);
  assert.equal(ok.cached, false);
  const entry = store.getCache('sess_cache');
  assert.equal(entry?.summary, '最终摘要：op_1 已派发。');
  assert.equal(entry?.lastMessageId, 'msg_1');
  assert.equal(entry?.sourceHarnessId, 'claude');

  // ④ 同 latestMessageId → 缓存命中，不再调用快模型。
  const reuse = await manager.prepareHandover({
    ...base,
    summarize: async () => {
      calls += 1;
      return '不应被调用';
    },
  });
  assert.equal(calls, 1, '缓存新鲜时不得再次调用快模型');
  assert.equal(reuse.cached, true);
  assert.equal(reuse.usedFallback, false, '缓存命中不算降级');
  assert.equal(reuse.brief.fallbackReason, 'cache_hit');
  assert.equal(reuse.brief.summary, '最终摘要：op_1 已派发。');
  assert.match(reuse.briefMarkdown, /最终摘要：op_1 已派发。/);
  // 缓存命中时客观事实骨架仍用本次的最新输入重算（不受缓存影响）。
  assert.match(reuse.briefMarkdown, /feat\/commander-resilience/);

  // ⑤ 消息推进 → 缓存失效，重新生成。
  const advanced = await manager.prepareHandover({
    ...base,
    latestMessageId: 'msg_2',
    summarize: async () => {
      calls += 1;
      return '推进后的新摘要';
    },
  });
  assert.equal(calls, 2);
  assert.equal(advanced.cached, false);
  assert.equal(advanced.brief.summary, '推进后的新摘要');
  assert.equal(store.getCache('sess_cache')?.lastMessageId, 'msg_2');
});

test('prepareHandover: 并发切换防抖——后一次切换取消前一次未完成的交接', async () => {
  const { store } = freshCache();
  const events: CommanderHandoverStatusEvent[] = [];
  const manager = new CommanderResilienceManager({ handoverCache: store, onEvent: (event) => events.push(event) });

  let aborted = false;
  const first = manager.prepareHandover({
    sessionId: 'sess_race',
    reason: 'manual_switch',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
    latestMessageId: 'msg_1',
    summarize: (_prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('旧交接被中止'));
          },
          { once: true },
        );
        // 即使不中断，也延迟给出结果：仍必须被判定为过期。
        setTimeout(() => resolve('过期的旧摘要'), 50);
      }),
  });

  assert.equal(manager.hasActiveHandover('sess_race'), true);

  const second = manager.prepareHandover({
    sessionId: 'sess_race',
    reason: 'manual_switch',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
    latestMessageId: 'msg_1',
    summarize: async () => '新一次切换的摘要',
  });

  await assert.rejects(first, (error: unknown) => {
    assert.ok(error instanceof CommanderHandoverAbortedError);
    assert.equal(error.superseded, true);
    assert.equal(error.name, 'CommanderHandoverAbortedError');
    return true;
  });

  const result = await second;
  assert.equal(result.brief.summary, '新一次切换的摘要');
  assert.equal(result.brief.mode, 'llm');

  // 过期结果绝不能写坏缓存：缓存里只能有新摘要。
  assert.equal(store.getCache('sess_race')?.summary, '新一次切换的摘要');

  // 状态事件里必须能看到 first 的失败与 second 的成功。
  const states = events.map((event) => event.state);
  assert.ok(states.filter((state) => state === 'running').length >= 2);
  assert.ok(states.includes('failed'));
  assert.equal(states.at(-1), 'completed');
  const failure = events.find((event) => event.state === 'failed');
  assert.match(String(failure?.error), /取代|取消/);
  assert.equal(manager.hasActiveHandover('sess_race'), false);
  // 被中止的交接不产生未处理拒绝：稍等再确认一次事件序列稳定。
  await tick(4);
  assert.equal(events.at(-1)?.state, 'completed');
});

test('prepareHandover: abortHandover / releaseSession 会取消进行中的交接并广播 idle', async () => {
  const events: CommanderHandoverStatusEvent[] = [];
  const manager = new CommanderResilienceManager({ onEvent: (event) => events.push(event) });

  const hang = (sessionId: string) =>
    manager.prepareHandover({
      sessionId,
      reason: 'manual_switch',
      fromHarnessId: 'claude',
      toHarnessId: 'codex',
      facts: FACTS,
      recentMessages: MESSAGES,
      summarize: (_prompt, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('被取消')), { once: true });
        }),
    });

  const pending = hang('sess_abort');
  await tick();
  assert.equal(manager.abortHandover('sess_abort'), true);
  assert.equal(manager.abortHandover('sess_abort'), false, '重复中止返回 false');
  await assert.rejects(pending, CommanderHandoverAbortedError);
  assert.equal(events.at(-1)?.state, 'failed');

  const pending2 = hang('sess_abort');
  await tick();
  manager.releaseSession('sess_abort');
  await assert.rejects(pending2, CommanderHandoverAbortedError);
  assert.equal(manager.hasSession('sess_abort'), false);
  assert.equal(events.at(-1)?.state, 'idle');
  assert.equal(events.at(-1)?.sessionId, 'sess_abort');
});

test('prepareHandover: 空 sessionId 立即拒绝', async () => {
  const manager = new CommanderResilienceManager();
  await assert.rejects(
    () =>
      manager.prepareHandover({
        sessionId: '   ',
        reason: 'manual_switch',
        fromHarnessId: 'claude',
        toHarnessId: 'codex',
        facts: FACTS,
      }),
    /non-empty sessionId/,
  );
  assert.throws(() => manager.registerSession({ sessionId: '' }), /non-empty sessionId/);
});

test('故障转移：L1 换凭据 → L2 跨引擎写黏性 → 熔断，并广播状态事件', async () => {
  const failoverEvents: CommanderFailoverStatusEvent[] = [];
  // 编排层策略单测：显式打开故障转移（默认配置已改为关闭，见 normalizeCommanderFailoverConfig）。
  const manager = new CommanderResilienceManager({
    config: normalizeCommanderFailoverConfig({ enabled: true }),
    onFailoverStatus: (event) => failoverEvents.push(event),
    isoNow: () => '2026-02-01T00:00:00.000Z',
  });
  manager.registerSession({ sessionId: 'sess_fo', projectId: 'proj_9', controller: makeController() });

  // 本轮产生副作用，L2 交接时需带防重提示。
  manager.beginTurn('sess_fo');
  manager.recordSideEffect('sess_fo', { tool: 'dispatch_operator', operatorId: 'op_1' });

  const rateLimit = Object.assign(new Error('429 Too Many Requests'), { status: 429 });

  // —— L1：同引擎顺延备选凭据 ——
  const l1 = manager.handleTurnError('sess_fo', { error: rateLimit, hasEmittedPartialOutput: true });
  assert.ok(l1);
  assert.equal(l1.action, 'switch_credential');
  assert.equal(l1.level, 'L1');
  assert.equal(l1.errorKind, 'rate_limit');
  assert.equal(l1.fromCredentialId, 'cred_a');
  assert.equal(l1.targetHarnessId, 'claude');
  assert.equal(l1.targetCredentialId, 'cred_b');
  assert.equal(l1.markPreviousAsInterrupted, true);
  assert.equal(l1.requiresHandover, true, '本轮有副作用时 L1 也需注入防重提示');
  assert.equal(l1.pendingSideEffects, 1);
  assert.equal(l1.limitReached, false);
  assert.equal(l1.sticky, null);

  // —— L2：跨 Harness，写黏性 ——
  const l2 = manager.handleTurnError('sess_fo', { error: rateLimit });
  assert.ok(l2);
  assert.equal(l2.action, 'switch_harness');
  assert.equal(l2.level, 'L2');
  assert.equal(l2.fromHarnessId, 'claude');
  assert.equal(l2.targetHarnessId, 'codex');
  assert.equal(l2.targetModelId, 'gpt-5');
  assert.equal(l2.requiresHandover, true);
  assert.equal(l2.sticky?.primaryHarnessId, 'claude');
  assert.equal(l2.sticky?.activeHarnessId, 'codex');
  assert.equal(l2.sticky?.primaryRecovered, false);

  // —— 熔断：本轮 L1/L2 额度已用尽 ——
  const fused = manager.handleTurnError('sess_fo', { error: rateLimit });
  assert.ok(fused);
  assert.equal(fused.action, 'abort');
  assert.equal(fused.level, null);
  assert.equal(fused.limitReached, true);
  assert.equal(fused.nonRetryable, false);

  // 自动交接判定：只有真实切换且开关打开才需要。
  assert.equal(manager.shouldAutoHandover(l2), true);
  assert.equal(manager.shouldAutoHandover(fused), false);
  assert.equal(manager.shouldAutoHandover(null), false);

  // 状态广播：只有真实切换（L1/L2）才广播；熔断 abort 静默以免噪声。
  assert.equal(failoverEvents.length, 2);
  assert.equal(failoverEvents[0].stickyActive, false);
  assert.equal(failoverEvents[0].primaryHarnessId, 'claude');
  assert.equal(failoverEvents[0].activeHarnessId, 'claude');
  assert.equal(failoverEvents[1].stickyActive, true);
  assert.equal(failoverEvents[1].activeHarnessId, 'codex');
  assert.equal(failoverEvents[1].projectId, 'proj_9');
  assert.equal(failoverEvents[1].primaryRecovered, false);
  assert.match(String(failoverEvents[1].lastFailoverReason), /rate_limit/);

  // —— 新一轮：单轮计数复位（保留黏性），副作用清空 ——
  manager.beginTurn('sess_fo');
  assert.equal(manager.listSideEffects('sess_fo').length, 0);
  const status = manager.getStickyStatus('sess_fo');
  assert.equal(status.stickyActive, true);
  assert.equal(status.activeHarnessId, 'codex');
  assert.equal(status.primaryHarnessId, 'claude');
});

test('故障转移：非可转移错误（用户中止 / 校验错）不切换也不重置黏性', () => {
  const failoverEvents: CommanderFailoverStatusEvent[] = [];
  // 编排层策略单测：显式打开故障转移（默认配置已改为关闭，见 normalizeCommanderFailoverConfig）。
  const manager = new CommanderResilienceManager({
    config: normalizeCommanderFailoverConfig({ enabled: true }),
    onFailoverStatus: (event) => failoverEvents.push(event),
  });
  manager.registerSession({ sessionId: 'sess_nr', controller: makeController() });

  const aborted = manager.handleTurnError('sess_nr', { error: new Error('The operation was aborted') });
  assert.ok(aborted);
  assert.equal(aborted.action, 'abort');
  assert.equal(aborted.nonRetryable, true);
  assert.equal(aborted.limitReached, false);

  const invalid = manager.handleTurnError('sess_nr', {
    error: Object.assign(new Error('bad request'), { status: 400 }),
  });
  assert.ok(invalid);
  assert.equal(invalid.action, 'abort');
  assert.equal(invalid.errorKind, 'invalid_input');
  // 黏性未被破坏，且非切换决策不广播。
  assert.equal(manager.getStickyStatus('sess_nr').stickyActive, false);
  assert.equal(failoverEvents.length, 0);
});

test('故障转移：黏性恢复只置位提示，绝不自动回切；显式 clearSticky 才回主引擎', () => {
  const failoverEvents: CommanderFailoverStatusEvent[] = [];
  // 编排层策略单测：显式打开故障转移（默认配置已改为关闭，见 normalizeCommanderFailoverConfig）。
  const manager = new CommanderResilienceManager({
    config: normalizeCommanderFailoverConfig({ enabled: true }),
    onFailoverStatus: (event) => failoverEvents.push(event),
  });
  manager.registerSession({ sessionId: 'sess_sticky', projectId: 'proj_s', controller: makeController() });

  // 未进入黏性时标记恢复无意义。
  assert.equal(manager.markPrimaryRecovered('sess_sticky'), null);

  const rateLimit = Object.assign(new Error('429 rate limited'), { status: 429 });
  manager.handleTurnError('sess_sticky', { error: rateLimit }); // L1
  const l2 = manager.handleTurnError('sess_sticky', { error: rateLimit }); // L2
  assert.equal(l2?.action, 'switch_harness');
  assert.equal(manager.getController('sess_sticky')?.activeHarness, 'codex');

  // 主引擎恢复 → 只置位 primaryRecovered，activeHarness 仍是备选（护栏 ②）。
  const recovered = manager.markPrimaryRecovered('sess_sticky');
  assert.ok(recovered);
  assert.equal(recovered.stickyActive, true);
  assert.equal(recovered.primaryRecovered, true);
  assert.equal(recovered.activeHarnessId, 'codex');
  assert.equal(recovered.primaryHarnessId, 'claude');
  assert.equal(manager.getController('sess_sticky')?.activeHarness, 'codex');
  assert.equal(manager.getController('sess_sticky')?.sticky?.primaryRecoveredAt, '2026-02-01T00:00:00.000Z');

  const eventsAfterRecover = failoverEvents.length;
  const again = manager.markPrimaryRecovered('sess_sticky');
  assert.equal(again?.primaryRecovered, true);
  assert.equal(failoverEvents.length, eventsAfterRecover + 1);

  // 用户显式确认回切。
  const cleared = manager.clearSticky('sess_sticky');
  assert.ok(cleared);
  assert.equal(cleared.stickyActive, false);
  assert.equal(cleared.primaryRecovered, false);
  assert.equal(cleared.activeHarnessId, 'claude');
  assert.equal(cleared.lastFailoverReason, undefined);
  assert.equal(manager.getController('sess_sticky')?.activeHarness, 'claude');
  assert.equal(manager.getController('sess_sticky')?.sticky, null);
});

test('故障转移：createFailoverController 工厂按 session 惰性创建一次', () => {
  let built = 0;
  const manager = new CommanderResilienceManager({
    createFailoverController: () => {
      built += 1;
      return makeController();
    },
  });

  assert.equal(built, 0, '登记前不得创建');
  manager.registerSession({ sessionId: 'sess_lazy' });
  assert.equal(built, 1);
  assert.ok(manager.getController('sess_lazy'));
  manager.handleTurnError('sess_lazy', { error: new Error('429 too many requests') });
  assert.equal(built, 1, '同一 session 只创建一次');

  // 工厂抛错时退化为「无控制器」，不影响主流程。
  const tolerant = new CommanderResilienceManager({
    createFailoverController: () => {
      throw new Error('工厂炸了');
    },
  });
  tolerant.registerSession({ sessionId: 'sess_bad' });
  assert.equal(tolerant.getController('sess_bad'), null);
  assert.equal(tolerant.handleTurnError('sess_bad', { error: new Error('429') }), null);
});

test('故障转移：未登记 session / enabled=false 时不做任何切换', () => {
  const manager = new CommanderResilienceManager();
  assert.equal(manager.handleTurnError('ghost', { error: new Error('429') }), null);
  assert.equal(manager.shouldAutoHandover(null), false);
  assert.equal(manager.getStickyStatus('ghost').stickyActive, false);

  const disabled = new CommanderResilienceManager({
    config: normalizeCommanderFailoverConfig({ enabled: false, autoHandoverOnSwitch: false }),
  });
  disabled.registerSession({ sessionId: 'sess_off', controller: makeController() });
  assert.equal(disabled.handleTurnError('sess_off', { error: new Error('429') }), null);
  assert.equal(disabled.shouldAutoHandover(null), false);
  // 配置快照是拷贝，外部改动不影响内部状态。
  const snapshot = disabled.configSnapshot;
  snapshot.chain.push({ harnessId: 'injected' });
  assert.equal(disabled.configSnapshot.chain.length, 0);
});

test('事件回调抛错不得中断交接 / 故障转移主流程', async () => {
  // 编排层策略单测：显式打开故障转移（默认配置已改为关闭，见 normalizeCommanderFailoverConfig）。
  const manager = new CommanderResilienceManager({
    config: normalizeCommanderFailoverConfig({ enabled: true }),
    onEvent: () => {
      throw new Error('WS 已断开');
    },
    onFailoverStatus: () => {
      throw new Error('WS 已断开');
    },
  });
  manager.registerSession({ sessionId: 'sess_sink', controller: makeController() });

  const prepared = await manager.prepareHandover({
    sessionId: 'sess_sink',
    reason: 'failover',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
    recentMessages: MESSAGES,
    summarize: async () => '摘要正文',
  });
  assert.equal(prepared.brief.summary, '摘要正文');

  manager.setEventSink(null);
  manager.setFailoverSink(null);
  const decision = manager.handleTurnError('sess_sink', { error: new Error('429 rate limited') });
  assert.equal(decision?.action, 'switch_credential');
});

test('prepareHandover: 无 summarize 且无最近对话时仍返回可用降级材料', async () => {
  const manager = new CommanderResilienceManager();
  const prepared = await manager.prepareHandover({
    sessionId: 'sess_empty',
    reason: 'manual_switch',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    facts: FACTS,
  });

  assert.equal(prepared.brief.mode, 'fallback');
  assert.equal(prepared.brief.messageCount, 0);
  assert.equal(prepared.usedFallback, true);
  assert.match(prepared.briefMarkdown, /无最近对话可节选/);
  assert.match(prepared.briefMarkdown, /## 客观事实骨架/);
  assert.equal(prepared.dividerPayload.fromHarnessName, 'claude');
  assert.equal(prepared.dividerPayload.toHarnessName, 'codex');
});
