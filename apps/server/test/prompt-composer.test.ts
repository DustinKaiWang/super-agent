import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GoalDetail, GoalHandoverSnapshot, Project } from '@super-agent/protocol';
import {
  COMMANDER_CORE_RULES,
  COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  GOAL_HANDOVER_DEFAULT_PROMPT,
  GOAL_RUNNER_DEFAULT_PROMPT,
  GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS,
  PromptComposer,
  PROMPT_TEMPLATE_KEYS,
  buildGoalDynamicStateHeader,
  buildGoalHandoverRehydrationPrompt,
  buildGoalRunnerPlanBlock,
  buildGoalStaticContractBlock,
  createDefaultPromptComposer,
  createMemoryPromptTemplateStorage,
  estimatePromptTokens,
  promptTemplateSettingKey,
  truncateHandoverNotes,
  truncateGoalRunnerPlan,
  type PromptTemplateStorage,
} from '../src/prompt-composer.js';
import { createPromptTemplateRoutes } from '../src/prompt-routes.js';
import {
  COMMANDER_BASE_PROMPT,
  OPERATOR_BASE_PROMPT,
  OPERATOR_WINDOWS_GUARDRAILS,
  composeCommanderSystemAppend,
  composeGoalDraftPrompt,
  composeGoalHandoverPrompt,
  composeGoalOperatorGuardrails,
  composeGoalRunnerSystemAppend,
  composeOperatorSystemAppend,
  isWindowsNodeOs,
} from '../src/prompts.js';

/* ============================================================
   FIXTURES
   ============================================================ */

function makeGoal(overrides: Partial<GoalDetail> = {}): GoalDetail {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: 'Prompt Composer 落地',
    status: 'running',
    objective: '把五套提示词模板收敛为可配置合成器，并保证静态/动态分离。',
    nonGoals: ['不改 web 控制台', '不做模板版本历史'],
    assumptions: ['SQLite app_settings 可用', '既有 API 向后兼容'],
    planMd: '# Plan\n\n- Wave 1: 协议层\n- Wave 2: 合成器与路由\n',
    baseBranch: 'dev',
    integrationBranch: 'sa/goal-prompt-composer',
    integrationWorktreePath: null,
    runnerSessionId: null,
    runnerHarnessId: null,
    runnerModelId: null,
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 24,
      maxDurationMinutes: 180,
      consecutiveFailureLimit: 3,
      maxCostUsd: 12.5,
    },
    mergePolicy: 'verify_then_human_merge',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    phases: [
      {
        id: 'p1',
        goalId: 'goal-1',
        seq: 1,
        title: '协议层',
        objective: '定义 Schema',
        status: 'done',
        gateType: 'auto',
        summary: 'schema 已合入',
      },
      {
        id: 'p2',
        goalId: 'goal-1',
        seq: 2,
        title: '合成器',
        objective: '实现 PromptComposer',
        status: 'running',
        gateType: 'manual',
      },
      {
        id: 'p3',
        goalId: 'goal-1',
        seq: 3,
        title: '路由挂载',
        objective: '挂载到 index.ts',
        status: 'pending',
        gateType: 'auto',
      },
    ],
    todos: [
      {
        id: 't1',
        goalId: 'goal-1',
        phaseId: 'p2',
        seq: 1,
        title: '实现 resolvePrompt',
        status: 'done',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 't2',
        goalId: 'goal-1',
        phaseId: 'p2',
        seq: 2,
        title: '补齐单测',
        detail: '覆盖 append/override/reset',
        status: 'in_progress',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 't3',
        goalId: 'goal-1',
        phaseId: 'p2',
        seq: 3,
        title: '挂载路由',
        status: 'pending',
        createdBy: 'user',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    criteria: [
      {
        id: 'c1',
        goalId: 'goal-1',
        seq: 1,
        title: 'pnpm build 通过',
        kind: 'command',
        command: 'pnpm build',
        required: true,
        status: 'passed',
        verifiedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'c2',
        goalId: 'goal-1',
        seq: 2,
        title: 'server 单测全绿',
        kind: 'command',
        command: 'pnpm --filter @super-agent/server test',
        required: true,
        status: 'failed',
        lastOutputExcerpt: '1 failing',
      },
      {
        id: 'c3',
        goalId: 'goal-1',
        seq: 3,
        title: '控制台人工抽查',
        kind: 'manual',
        required: false,
        status: 'pending',
      },
    ],
    usageSummary: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: null,
      dispatchCount: 0,
      runnerSessionCount: 1,
      operatorSessionCount: 2,
    },
    ...overrides,
  };
}

function makeSnapshot(tacticalSummary: string): GoalHandoverSnapshot {
  return {
    goalId: 'goal-1',
    goalTitle: 'Prompt Composer 落地',
    status: 'running',
    objective: 'objective-from-snapshot',
    planMd: 'plan-from-snapshot',
    currentPhaseId: 'p2',
    phaseSummaries: [],
    openTodos: [],
    criteria: [],
    tacticalSummary,
    generatedAt: '2026-02-02T00:00:00.000Z',
  };
}

const project = {
  id: 'proj-1',
  name: 'Super Agent',
  repoPath: '/tmp/super-agent',
  defaultBranch: 'dev',
  autoMerge: false,
  memorySnapshot: '',
} as unknown as Project;

function makeComposer(seed: Record<string, string> = {}): {
  composer: PromptComposer;
  storage: PromptTemplateStorage;
} {
  const storage = createMemoryPromptTemplateStorage(seed);
  return { composer: new PromptComposer(storage, () => '2026-03-03T00:00:00.000Z'), storage };
}

async function requestJson(
  app: ReturnType<typeof createPromptTemplateRoutes>,
  route: string,
  method: string,
  body?: unknown,
): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/* ============================================================
   TEMPLATE REGISTRY
   ============================================================ */

test('listTemplates exposes all five named templates with defaults', () => {
  const { composer } = makeComposer();
  const templates = composer.listTemplates();
  assert.equal(templates.length, 5);
  assert.deepEqual(
    templates.map((t) => t.key),
    [
      'commander.interactive',
      'commander.goal_runner',
      'commander.goal_handover',
      'goal.draft_blueprint',
      'operator.goal_guardrails',
    ],
  );
  assert.deepEqual(
    templates.map((t) => t.key),
    [...PROMPT_TEMPLATE_KEYS],
  );
  for (const template of templates) {
    assert.ok(template.title.length > 0, `${template.key} title empty`);
    assert.ok(template.description.length > 0, `${template.key} description empty`);
    assert.ok(template.defaultContent.length > 100, `${template.key} default content too short`);
    assert.equal(template.mode, 'append');
    assert.equal(template.customContent, '');
    assert.equal(template.isCustomized, false);
  }
  // commander.interactive must stay the single source of COMMANDER_BASE_PROMPT.
  assert.equal(composer.getTemplate('commander.interactive').defaultContent, COMMANDER_BASE_PROMPT);
  assert.equal(composer.getTemplate('commander.goal_runner').defaultContent, GOAL_RUNNER_DEFAULT_PROMPT);
  assert.throws(() => composer.getTemplate('nope' as never), /未知的提示词模板 key/);
});

test('goal templates encode the required hard constraints', () => {
  const { composer } = makeComposer();
  const runner = composer.resolvePrompt('commander.goal_runner');
  assert.match(runner, /Non-Goals/);
  assert.match(runner, /绝不弱化验收标准/);
  assert.match(runner, /护栏/);
  assert.match(runner, /清洁轮转/);

  const handover = composer.resolvePrompt('commander.goal_handover');
  assert.match(handover, /600/);
  assert.match(handover, /不要复述|不复述/);

  const draft = composer.resolvePrompt('goal.draft_blueprint');
  assert.match(draft, /nonGoals/);
  assert.match(draft, /criteria/);
  assert.match(draft, /assumptions/);
  assert.match(draft, /guardrails/);
  assert.match(draft, /2–5/);
  // 终局阶段必须规划隔离真实环境部署启动 + 端到端主路径实测的 criteria。
  assert.match(draft, /每阶段过程验证（构建 \+ 相关单测 \+ 阶段行为）/);
  assert.match(draft, /凡涉及可运行代码还须在终局阶段配置「隔离真实环境部署启动 \+ 端到端主路径实测」的 command\/artifact 验收标准/);

  const guardrails = composer.resolvePrompt('operator.goal_guardrails');
  assert.match(guardrails, /sa\/goal-/);
  assert.match(guardrails, /验收门槛/);
  assert.match(guardrails, /证据/);
  // 通用执行纪律已统一下沉到 OPERATOR_BASE_PROMPT，Goal 附加守则不再重复大文件条款。
  assert.ok(!/大文件防压缩/.test(guardrails));
  assert.ok(!/offset\/limit/.test(guardrails));
  assert.match(guardrails, /收敛与诚实/);
  assert.match(OPERATOR_BASE_PROMPT, /大文件防压缩/);
});

/* ============================================================
   WAVE OPT-1-FINAL: COMMANDER 定稿 / OPERATOR 通用护栏 / WINDOWS OS 注入
   ============================================================ */

test('COMMANDER_INTERACTIVE_DEFAULT_PROMPT keeps all six hard contracts and stays compact', () => {
  const prompt = COMMANDER_BASE_PROMPT;

  // 1) 角色红线：不亲自写代码/改文件，界面验收交 Operator
  assert.match(prompt, /不亲自写代码、改文件、写长文档、跑命令或操作内置浏览器/);
  assert.match(prompt, /排查、命令实测与界面验收一律交由对应节点 Operator 执行并回传结果或截图/);
  // 1b) 读档红线：禁止亲自跨文件读源码/通读大文件，检索外包轻量只读 Operator
  assert.match(prompt, /上下文昂贵且不能跑检索/);
  assert.match(prompt, /禁止亲自跨文件读源码\/翻找调用链\/通读大文件/);
  assert.match(prompt, /烧 Token 撑爆上下文/);
  assert.ok(prompt.includes('仅读用户附件图片、验收 Operator 成品截图、≤2 次已知路径短摘要、`inspect_operator` 与单文件 Diff'));
  assert.ok(prompt.includes("检索/溯源/摸底/定位大文件行号，派轻量只读 Operator（`writeAccess: 'readonly'`，快模型）命令行检索后首行结论/行号"));
  assert.equal(prompt.match(/跨文件读源码/g)?.length, 1, 'read boundary must not be duplicated');
  // 2) 主分支保护：受保护时先切/建 sa/ 分支
  assert.match(prompt, /主分支受保护时先切\/建 `sa\/` 目标分支再合并/);
  // 3) 并串拆单与算力分流
  for (const anchor of [
    '并串拆单',
    '并行波次',
    '共享协议/接口契约',
    '前置小单',
    '扇出',
    '>1000行',
    '行锚点拆小切片',
    '跨进程冒烟/大回归',
    '拆单执行',
    '`list_nodes_and_capabilities`',
    '实时健康度与余量',
    '`pinnedOperators`',
    '`send_to_operator`',
    '`dispatch_operator`',
  ]) {
    assert.ok(prompt.includes(anchor), `missing commander contract: ${anchor}`);
  }
  // 4) 分级验收
  assert.ok(prompt.includes('`inspect_operator`'));
  assert.ok(prompt.includes('`merge_operator_branch`'));
  // 4b) 双层验收门禁：过程验证每子单不省略 + 终局真实环境部署启动端到端验收（最高权重）。
  for (const anchor of [
    '双层验收：交付质量第一责任，缺真环境实证不算完成',
    '过程验证（每子单必过、绝不省略）',
    'Operator 做受影响包构建/`typecheck`/单测',
    '经 `inspect_operator` 核 Diff 与实测达标即 `merge_operator_branch`，防带病合入',
    '终局真实环境端到端（最高权重）',
    '单测/编译全绿≠交付',
    '涉可运行代码全部合入后派独立验收 Operator',
    '隔离真实环境部署启动服务/应用/CLI',
    '不扰线上端口数据',
    '走通真实端到端主路径',
    '纯文档/配置按产物验',
    '修补只复验失败点，忌无限',
  ]) {
    assert.ok(prompt.includes(anchor), `missing double acceptance gate: ${anchor}`);
  }
  // 5) 输出底栏契约（飞书与快捷按钮解析）
  for (const anchor of ['`---`', '**已完成**', '**在途状态**', '**待决策**', '`A/B/C`', '`[推荐]`']) {
    assert.ok(prompt.includes(anchor), `missing status contract: ${anchor}`);
  }
  // 6) 飞书文件回传 / Goal 起草 / 调度策略沉淀
  assert.ok(prompt.includes('`[[send-file:/绝对路径/文件名]]`'));
  assert.ok(prompt.includes('`goal_draft`'));
  // 建立长程任务前移确认门禁：须用户明确同意才可 goal_draft。
  assert.ok(prompt.includes('须用户明确同意才 `goal_draft`'), 'commander prompt must gate goal_draft on explicit user consent');
  assert.ok(prompt.includes('对话对齐'));
  assert.ok(prompt.includes('方案确认后 `goal_control`'));
  assert.ok(prompt.includes('phaseSeq'));
  assert.ok(prompt.includes('nonGoals'));
  assert.ok(prompt.includes("routing_policy(action: 'get')"));

  // 长度：去空白与 Markdown 强调符后的字数 ≤ 1360（控高价模型 token 成本）。
  const compactCharCount = prompt.replace(/\s+/g, '').replace(/[`*]/g, '').length;
  assert.ok(compactCharCount <= 1360, `commander prompt too long: ${compactCharCount} chars`);
  assert.ok(estimatePromptTokens(prompt) < 800, 'commander prompt token estimate regressed');
});

test('plain operator prompt shares the generic cheap-model guardrails', () => {
  const plain = composeOperatorSystemAppend({ branch: 'sa/op-1' });

  // 同一份 OPERATOR_BASE_PROMPT 单源共享（普通 Operator 与 Goal Operator 无重复）。
  assert.ok(plain.startsWith(OPERATOR_BASE_PROMPT));
  for (const anchor of [
    '早落地控步数',
    '前 1/3 步内完成定位并开始实质编辑',
    '大文件防压缩',
    'offset/limit ≤100',
    '最小精准验证',
    '受影响子包的 typecheck 与精准单测',
    '长命令防阻塞',
    '后台执行并短轮询查日志',
    '防止触发空闲超时',
    '聚焦与回执',
  ]) {
    assert.ok(plain.includes(anchor), `missing operator guardrail: ${anchor}`);
  }
  // 非 Windows 节点不注入 Windows 护栏。
  assert.ok(!plain.includes('Windows 节点执行避坑纪律'));
});

test('composeOperatorSystemAppend injects Windows guardrails only for Windows nodes', () => {
  const windowsOsSamples = ['Windows 10.0.26300', 'win32', 'Microsoft Windows Server 2022'];
  for (const nodeOs of windowsOsSamples) {
    const rendered = composeOperatorSystemAppend({ branch: 'sa/op-1', nodeOs });
    assert.ok(rendered.includes(OPERATOR_WINDOWS_GUARDRAILS), `expected Windows guardrails for ${nodeOs}`);
    assert.ok(rendered.includes('os error 206'), `missing os error 206 for ${nodeOs}`);
    assert.ok(rendered.includes('PowerShell 5.1'), `missing PowerShell 5.1 for ${nodeOs}`);
    assert.ok(rendered.includes('UTF8Encoding($false)'), `missing UTF-8 no-BOM rule for ${nodeOs}`);
  }

  const nonWindowsOsSamples = ['Linux 3.10.0-957.el7.x86_64', 'Darwin 24.0.0', '', undefined];
  for (const nodeOs of nonWindowsOsSamples) {
    const rendered = composeOperatorSystemAppend({ branch: 'sa/op-1', nodeOs });
    assert.ok(!rendered.includes('Windows 节点执行避坑纪律'), `unexpected Windows guardrails for ${String(nodeOs)}`);
    assert.ok(!rendered.includes('os error 206'), `unexpected os error 206 for ${String(nodeOs)}`);
    // 零额外 token：与非 Windows 内容完全一致
    assert.equal(rendered, composeOperatorSystemAppend({ branch: 'sa/op-1' }));
  }

  assert.equal(isWindowsNodeOs('Windows 10.0.26300'), true);
  assert.equal(isWindowsNodeOs('win32'), true);
  assert.equal(isWindowsNodeOs('Linux 3.10.0-957.el7.x86_64'), false);
  assert.equal(isWindowsNodeOs('Darwin 24.0.0'), false);
  assert.equal(isWindowsNodeOs(undefined), false);
});

test('goal mode keeps goal-specific guardrails without duplicating generic rules', () => {
  const withGoal = composeOperatorSystemAppend({
    branch: 'sa/op-1',
    goal: makeGoal(),
    nodeOs: 'Windows 10.0.26300',
  });

  assert.ok(withGoal.includes('## Goal 模式附加守则（Operator）'));
  assert.ok(withGoal.includes('不擅自修改验收门槛'));
  assert.ok(withGoal.includes('可复核证据'));
  assert.ok(withGoal.includes('sa/goal-'));
  // Windows 护栏与通用纪律同时在位，且大文件条款只出现一次（单源）。
  assert.ok(withGoal.includes('Windows 节点执行避坑纪律'));
  assert.equal(withGoal.split('大文件防压缩').length - 1, 1, 'big-file rule must appear exactly once');
});

/* ============================================================
   APPEND / OVERRIDE / RESET / LEGACY FALLBACK
   ============================================================ */

test('append mode keeps the default and appends custom content', () => {
  const { composer, storage } = makeComposer();
  const entry = composer.updateTemplate({
    key: 'operator.goal_guardrails',
    mode: 'append',
    customContent: '  额外要求：报告里必须列出未执行项。  ',
  });
  assert.equal(entry.mode, 'append');
  assert.equal(entry.isCustomized, true);
  assert.equal(entry.updatedAt, '2026-03-03T00:00:00.000Z');
  assert.equal(entry.customContent, '  额外要求：报告里必须列出未执行项。  ');

  const resolved = composer.resolvePrompt('operator.goal_guardrails');
  assert.ok(resolved.startsWith(entry.defaultContent));
  assert.ok(resolved.includes('## 用户自定义追加指令'));
  assert.ok(resolved.includes('额外要求：报告里必须列出未执行项。'));

  // Persisted under the namespaced key as JSON.
  const stored = JSON.parse(storage.getSetting(promptTemplateSettingKey('operator.goal_guardrails')) ?? '');
  assert.equal(stored.mode, 'append');
  assert.equal(stored.updatedAt, '2026-03-03T00:00:00.000Z');
});

test('override mode replaces the default when custom content is non-empty', () => {
  const { composer } = makeComposer();
  composer.updateTemplate({
    key: 'goal.draft_blueprint',
    mode: 'override',
    customContent: '# 自定义起草指令\n只输出 JSON。',
  });
  const resolved = composer.resolvePrompt('goal.draft_blueprint');
  assert.equal(resolved, '# 自定义起草指令\n只输出 JSON。');

  // Blank override must never blank out the prompt: falls back to the default.
  composer.updateTemplate({ key: 'goal.draft_blueprint', mode: 'override', customContent: '   ' });
  const fallback = composer.resolvePrompt('goal.draft_blueprint');
  assert.equal(fallback, composer.getTemplate('goal.draft_blueprint').defaultContent);
});

test('resetTemplate restores the built-in default', () => {
  const { composer, storage } = makeComposer();
  const defaultContent = composer.getTemplate('commander.goal_handover').defaultContent;
  composer.updateTemplate({
    key: 'commander.goal_handover',
    mode: 'override',
    customContent: 'custom handover',
  });
  assert.equal(composer.resolvePrompt('commander.goal_handover'), 'custom handover');

  const reset = composer.resetTemplate('commander.goal_handover');
  assert.equal(reset.mode, 'append');
  assert.equal(reset.customContent, '');
  assert.equal(reset.isCustomized, false);
  assert.equal(reset.updatedAt, null);
  assert.equal(composer.resolvePrompt('commander.goal_handover'), defaultContent);
  assert.equal(storage.getSetting(promptTemplateSettingKey('commander.goal_handover')), null);
});

test('resetTemplate also works for storages without deleteSetting', () => {
  const map = new Map<string, string>();
  const storage: PromptTemplateStorage = {
    getSetting: (key) => (map.has(key) ? (map.get(key) as string) : ''),
    setSetting: (key, value) => {
      map.set(key, value);
    },
  };
  const composer = new PromptComposer(storage);
  composer.updateTemplate({
    key: 'commander.interactive',
    mode: 'append',
    customContent: 'legacy-ish',
  });
  const reset = composer.resetTemplate('commander.interactive');
  assert.equal(reset.isCustomized, false);
  assert.equal(composer.resolvePrompt('commander.interactive'), COMMANDER_BASE_PROMPT);
});

test('legacy commander_custom_prompt is read as an append-mode fallback', () => {
  const { composer } = makeComposer({ commander_custom_prompt: '旧版本追加指令' });
  const entry = composer.getTemplate('commander.interactive');
  assert.equal(entry.mode, 'append');
  assert.equal(entry.customContent, '旧版本追加指令');
  assert.equal(entry.isCustomized, true);
  assert.equal(entry.updatedAt, null);
  assert.ok(composer.resolvePrompt('commander.interactive').endsWith('旧版本追加指令'));
  // Other templates must not pick up the legacy value.
  assert.equal(composer.getTemplate('commander.goal_runner').customContent, '');
});

test('new template key wins over the legacy key, and reset retires the legacy value', () => {
  const { composer } = makeComposer({ commander_custom_prompt: '旧值' });
  composer.updateTemplate({
    key: 'commander.interactive',
    mode: 'override',
    customContent: '新值',
  });
  assert.equal(composer.resolvePrompt('commander.interactive'), '新值');

  composer.resetTemplate('commander.interactive');
  // Legacy key cleared too → back to the pure default.
  assert.equal(composer.resolvePrompt('commander.interactive'), COMMANDER_BASE_PROMPT);
});

test('corrupt stored JSON falls back safely instead of throwing', () => {
  const { composer } = makeComposer({ 'prompt_template:commander.goal_runner': '{broken' });
  const entry = composer.getTemplate('commander.goal_runner');
  assert.equal(entry.mode, 'append');
  assert.equal(entry.customContent, '');
  assert.equal(composer.resolvePrompt('commander.goal_runner'), GOAL_RUNNER_DEFAULT_PROMPT);
});

/* ============================================================
   TOKEN ESTIMATION / PREVIEW
   ============================================================ */

test('estimatePromptTokens is non-negative and scales with CJK vs ASCII', () => {
  assert.equal(estimatePromptTokens(''), 0);
  assert.ok(estimatePromptTokens('中文') >= 1);
  assert.equal(estimatePromptTokens('a'.repeat(4)), 1);
  assert.equal(estimatePromptTokens('a'.repeat(8)), 2);
  assert.ok(
    estimatePromptTokens('中'.repeat(10)) > estimatePromptTokens('a'.repeat(10)),
    'CJK should cost more tokens per char than ASCII',
  );
});

test('previewEffective reflects drafts without persisting them', () => {
  const { composer } = makeComposer();
  const base = composer.previewEffective('commander.goal_runner');
  assert.equal(base.key, 'commander.goal_runner');
  assert.equal(base.mode, 'append');
  assert.equal(base.effectivePrompt, composer.resolvePrompt('commander.goal_runner'));
  assert.equal(base.charCount, base.effectivePrompt.length);
  assert.ok(base.estimatedTokens > 0);

  const withAppend = composer.previewEffective('commander.goal_runner', {
    mode: 'append',
    customContent: '补充：每轮必须汇报预算消耗。',
  });
  assert.equal(withAppend.mode, 'append');
  assert.ok(withAppend.charCount > base.charCount);
  assert.ok(withAppend.estimatedTokens > base.estimatedTokens);
  assert.ok(withAppend.effectivePrompt.includes('补充：每轮必须汇报预算消耗。'));

  const override = composer.previewEffective('commander.goal_runner', {
    mode: 'override',
    customContent: '只有这一句。',
  });
  assert.equal(override.effectivePrompt, '只有这一句。');
  assert.ok(override.estimatedTokens < base.estimatedTokens);
  assert.ok(override.estimatedTokens >= 0);

  // Drafts must not mutate stored state.
  assert.equal(composer.getTemplate('commander.goal_runner').customContent, '');
  assert.equal(composer.getTemplate('commander.goal_runner').mode, 'append');
});

/* ============================================================
   STATIC / DYNAMIC SPLIT
   ============================================================ */

test('buildGoalStaticContractBlock is deterministic and ignores dynamic mutations', () => {
  const goal = makeGoal();
  const first = buildGoalStaticContractBlock(goal);
  const second = buildGoalStaticContractBlock(goal);
  assert.equal(first, second, 'static block must be byte-identical across calls');

  // Required contract facts present.
  assert.match(first, /goal-1/);
  assert.match(first, /Prompt Composer 落地/);
  assert.match(first, /把五套提示词模板收敛为可配置合成器/);
  assert.match(first, /不改 web 控制台/);
  assert.match(first, /SQLite app_settings 可用/);
  assert.match(first, /pnpm build 通过/);
  assert.match(first, /选填\/manual/);
  assert.match(first, /必填\/command/);
  assert.match(first, /最大并发 Operator：2/);
  assert.match(first, /连续失败上限：3/);
  assert.match(first, /\$12\.5/);
  assert.match(first, /sa\/goal-prompt-composer/);

  // Dynamic-only facts must NOT leak into the cached static block.
  assert.doesNotMatch(first, /进行中/);
  assert.doesNotMatch(first, /已通过/);
  assert.doesNotMatch(first, /updatedAt|2026-01-01/);
  assert.doesNotMatch(first, /当前 Phase/);

  // Mutating todo/criteria/phase status must not change the block (KV cache safe).
  const mutated = makeGoal({
    phases: goal.phases.map((p) => ({ ...p, status: 'pending' as const, summary: undefined })),
    todos: goal.todos.map((t) => ({ ...t, status: 'blocked' as const, title: 'changed' })),
    criteria: goal.criteria.map((c) => ({ ...c, status: 'pending' as const })),
    updatedAt: '2027-12-31T00:00:00.000Z',
  });
  assert.equal(buildGoalStaticContractBlock(mutated), first);
});

test('buildGoalDynamicStateHeader summarises state and warns at the soft watermark', () => {
  const header = buildGoalDynamicStateHeader(makeGoal());
  const lines = header.split('\n');
  assert.ok(lines.length >= 3 && lines.length <= 6, `expected 3-6 lines, got ${lines.length}`);
  assert.match(header, /当前 Phase：合成器（第 2\/3 阶段 · running）/);
  assert.match(header, /进行中 1/);
  assert.match(header, /待办 1/);
  assert.match(header, /已通过 1/);
  assert.match(header, /未通过 2/);
  assert.doesNotMatch(header, /水位提醒/);

  const warned = buildGoalDynamicStateHeader(makeGoal(), { contextUsagePct: 80 });
  assert.match(warned, /水位提醒/);
  assert.match(warned, /80%/);
  assert.match(warned, /600/);
  assert.ok(warned.split('\n').length <= 6);

  const explicit = buildGoalDynamicStateHeader(makeGoal(), { softWatermark: true });
  assert.match(explicit, /水位提醒/);

  const belowWatermark = buildGoalDynamicStateHeader(makeGoal(), { contextUsagePct: 40 });
  assert.doesNotMatch(belowWatermark, /水位提醒/);

  // Phase-less / todo-less goals still produce a valid short header.
  const bare = buildGoalDynamicStateHeader(makeGoal({ phases: [], todos: [], criteria: [] }));
  assert.match(bare, /无（无阶段或阶段已全部结束）/);
  assert.ok(bare.split('\n').length >= 3);
});

test('interactive Commander and Goal Runner share the single-source core rules', () => {
  assert.equal(COMMANDER_BASE_PROMPT, COMMANDER_INTERACTIVE_DEFAULT_PROMPT);
  assert.ok(COMMANDER_INTERACTIVE_DEFAULT_PROMPT.includes(COMMANDER_CORE_RULES));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes(COMMANDER_CORE_RULES));

  for (const anchor of [
    '经用户确认再派单',
    '只做讨论对齐、架构决策、任务拆解、派单调度、Diff 验收与分支合并',
    '不亲自写代码、改文件、写长文档、跑命令或操作内置浏览器',
    '禁止亲自跨文件读源码/翻找调用链/通读大文件',
    '主分支受保护时先切/建 `sa/` 目标分支再合并',
    '并串拆单',
    '控粒度省成本',
    '算力分流',
    '验收：',
  ]) {
    assert.ok(COMMANDER_CORE_RULES.includes(anchor), `missing core rule: ${anchor}`);
  }

  for (const interactiveOnly of [
    '**已完成**',
    '[[send-file:',
    '`goal_draft`',
    '`goal_control`',
    '`goal_list`',
    '`goal_get_report`',
    '`routing_policy',
  ]) {
    assert.ok(COMMANDER_INTERACTIVE_DEFAULT_PROMPT.includes(interactiveOnly), `missing interactive increment: ${interactiveOnly}`);
  }

  // Goal Runner adds autonomous long-running guidance without the old conflict authorization.
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('waiting_human'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('`inspect_operator`'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('绝不亲自跑 shell 命令或操作内置浏览器'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('已直接注入在当前系统提示词的静态前缀中'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('includePlan: true'));
  assert.doesNotMatch(GOAL_RUNNER_DEFAULT_PROMPT, /命令、内置浏览器实测、读文档与产物都行/);
  assert.doesNotMatch(GOAL_RUNNER_DEFAULT_PROMPT, /严禁亲自写代码、改文件或大范围翻代码库/);
});

test('composeGoalRunnerSystemAppend injects plan.md once and falls back to the static contract', () => {
  const goal = makeGoal();
  const planMd = '# 完整方案\n\n## 目标\n只注入这一份方案\n\n## 红线\n- 不改 web 控制台\n';
  const withPlan = composeGoalRunnerSystemAppend({
    goal,
    project,
    routingPolicy: '优先远端节点',
    planMd,
    composer: makeComposer().composer,
  });
  assert.ok(withPlan.includes(GOAL_RUNNER_DEFAULT_PROMPT));
  assert.ok(withPlan.includes('优先远端节点'));
  assert.ok(withPlan.includes('Super Agent'));
  assert.ok(withPlan.includes('## 长程任务方案（plan.md · 静态前缀）'));
  assert.ok(withPlan.includes(planMd.trim()));
  assert.ok(!withPlan.includes(buildGoalStaticContractBlock(goal)));
  assert.doesNotMatch(withPlan, /## Goal 契约（静态权威原文/);
  assert.doesNotMatch(withPlan, /水位提醒/);

  const fallback = composeGoalRunnerSystemAppend({
    goal,
    project,
    composer: makeComposer().composer,
  });
  assert.ok(fallback.includes(buildGoalStaticContractBlock(goal)));
  assert.ok(!fallback.includes('## 长程任务方案（plan.md · 静态前缀）'));

  const whitespaceFallback = composeGoalRunnerSystemAppend({
    goal,
    planMd: '   \n\t',
    composer: makeComposer().composer,
  });
  assert.equal(buildGoalRunnerPlanBlock(goal, '   \n\t'), buildGoalStaticContractBlock(goal));
  assert.ok(whitespaceFallback.includes(buildGoalStaticContractBlock(goal)));
});

test('composeGoalRunnerSystemAppend inherits commander_custom_prompt without duplication', () => {
  const goal = makeGoal();
  const globalCustom = '全局红线：禁止改生产配置；改动保持聚焦。';
  const { composer } = makeComposer({ commander_custom_prompt: globalCustom });

  const inherited = composeGoalRunnerSystemAppend({ goal, project, planMd: '# Plan', composer });
  assert.ok(inherited.includes(`## 用户自定义追加指令\n${globalCustom}`));
  assert.equal(inherited.split(globalCustom).length - 1, 1);

  const explicit = composeGoalRunnerSystemAppend({
    goal,
    project,
    planMd: '# Plan',
    customAppend: `  ${globalCustom}  `,
    composer,
  });
  assert.equal(explicit.split(globalCustom).length - 1, 1);

  // If the Goal Runner template already appended the same text, don't repeat it.
  composer.updateTemplate({
    key: 'commander.goal_runner',
    mode: 'append',
    customContent: globalCustom,
  });
  const deduped = composeGoalRunnerSystemAppend({ goal, project, planMd: '# Plan', composer });
  assert.equal(deduped.split(globalCustom).length - 1, 1);
});

test('composeGoalRunnerSystemAppend truncates overlong plan.md keeping head and tail with goal_get_active hint', () => {
  const goal = makeGoal();
  const tailMarker = 'TAIL_ACCEPTANCE_ANCHOR_9876';
  const longPlan = `# 超长方案\n${'- 很长的方案条目，包含足够多的上下文细节。\n'.repeat(600)}\n${tailMarker}`;
  assert.ok(longPlan.length > GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS);
  const prompt = composeGoalRunnerSystemAppend({ goal, planMd: longPlan });

  assert.equal(GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS, 8_000);
  assert.ok(prompt.includes('已保留头尾摘要'));
  assert.ok(prompt.includes('goal_get_active'));
  assert.ok(prompt.includes('# 超长方案'));
  assert.ok(prompt.includes(tailMarker));
  assert.ok(!prompt.includes(longPlan));
  assert.ok(truncateGoalRunnerPlan(longPlan).length <= GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS);
  assert.ok(buildGoalRunnerPlanBlock(goal, longPlan).includes('goal_get_active'));

  const shortPrompt = composeGoalRunnerSystemAppend({ goal, planMd: '# 短方案\n\n- 单步完成\n' });
  assert.ok(!shortPrompt.includes('已保留头尾摘要'));
});

test('goal runner prompt keeps free-form acceptance/reporting and commander stays under char budget', () => {
  // 自由验收：结论用 goal_record_criterion_result 登记，summary 写清验证方式与证据。
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('goal_record_criterion_result'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('summary'));
  // UI 强看图门禁：当阶段内真机截屏 + 逐张亲看截图 + 非空 evidenceArtifacts。
  for (const anchor of [
    '凡涉及界面/配置的阶段，须在当阶段结束前派独立验收 Operator 在贴近真实的脏数据下真机截屏并回传路径',
    '禁止把界面验证全部推到最后阶段',
    '亲自逐张读取验收截图核验',
    '非空 `evidenceArtifacts`',
    '仅凭 Operator 文字摘要或空 `evidenceArtifacts` 不得放行',
  ]) {
    assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes(anchor), `missing goal runner UI evidence gate: ${anchor}`);
  }
  // 共享底座放行读取验收截图（扫除制度障碍，单源一条）。
  assert.equal(COMMANDER_CORE_RULES.match(/验收 Operator 成品截图/g)?.length, 1);
  // 终局真环境端到端门禁：ready_to_merge 前隔离真实环境部署启动 + 端到端主路径实测 + 留证。
  for (const anchor of [
    '每阶段子单的过程验证不省略（合入前核对 Diff 与构建/`typecheck`/单测实测）',
    '终局真环境实测：进入 `ready_to_merge` 前，凡涉及可运行代码，须派独立验收 Operator 在隔离真实环境部署启动并实测端到端主路径',
    '命令输出/日志/截图必须写入 `evidenceArtifacts`',
    '不得仅凭单测/编译通过收口',
  ]) {
    assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes(anchor), `missing goal runner final E2E gate: ${anchor}`);
  }
  // 自由报告：由 goal_write_report 写入，不规定固定模板。
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('goal_write_report'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('不规定固定模板'));
  // 渐进报告：每完成阶段/里程碑/暂停前增量更新，全部完成后再定稿。
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('不要等到全部结束才写报告'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('每完成一个阶段（Phase）或关键里程碑/暂停前'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('增量更新报告'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('全部完成后定稿总结'));
  assert.ok(GOAL_RUNNER_DEFAULT_PROMPT.includes('plan.md'));
  // Commander 字数红线（去空白与 Markdown 强调符后 ≤ 1360）。
  const commanderCompact = COMMANDER_BASE_PROMPT.replace(/\s+/g, '').replace(/[`*]/g, '').length;
  assert.ok(commanderCompact <= 1360, `commander prompt too long: ${commanderCompact} chars`);
});

/* ============================================================
   HANDOVER REHYDRATION
   ============================================================ */

test('buildGoalHandoverRehydrationPrompt restores dynamic state without repeating the static plan', () => {
  const goal = makeGoal();
  const notes = '踩坑：tsx 下 node:test 需要 --import 参数。下一步：合并 prompt-routes。';
  const prompt = buildGoalHandoverRehydrationPrompt(goal, makeSnapshot(notes));

  // Static plan/contract stays in the System Prompt and must not be pasted again.
  assert.ok(!prompt.includes(goal.objective));
  assert.ok(!prompt.includes(goal.nonGoals[0]));
  assert.ok(!prompt.includes(goal.assumptions[0]));
  assert.ok(!prompt.includes(goal.planMd));
  assert.ok(!prompt.includes(goal.integrationBranch));
  assert.doesNotMatch(prompt, /Goal 契约原文|planMd（原文/);

  // Dynamic state only.
  assert.match(prompt, /Goal ID：goal-1/);
  assert.match(prompt, /当前 Phase：合成器（第 2\/3 阶段 · running）/);

  // Phase statuses.
  assert.match(prompt, /协议层 · done/);
  assert.match(prompt, /合成器 · running · manual gate/);
  assert.match(prompt, /路由挂载 · pending/);

  // Open todos only (the done one is omitted) and unfinished criteria only.
  assert.match(prompt, /补齐单测/);
  assert.match(prompt, /挂载路由/);
  assert.doesNotMatch(prompt, /实现 resolvePrompt/);
  assert.match(prompt, /server 单测全绿/);
  assert.match(prompt, /最近输出：1 failing/);
  assert.doesNotMatch(prompt, /命令：`pnpm --filter/);
  assert.doesNotMatch(prompt, /pnpm build 通过/); // already passed

  // Tactical notes appended last.
  assert.ok(prompt.includes(notes));
  // The snapshot's stale copies must NOT override the SQLite原文.
  assert.doesNotMatch(prompt, /objective-from-snapshot/);
  assert.doesNotMatch(prompt, /plan-from-snapshot/);
});

test('buildGoalHandoverRehydrationPrompt hard-truncates tactical notes to 600 chars', () => {
  const goal = makeGoal();
  const longNotes = '很长的战术交接'.repeat(200);
  const prompt = buildGoalHandoverRehydrationPrompt(goal, makeSnapshot(longNotes));

  const tail = prompt.slice(prompt.indexOf('上一轮战术交接'));
  const notesSection = tail.slice(tail.indexOf('\n') + 1).trim();
  assert.ok(notesSection.length <= 600, `tactical notes leaked ${notesSection.length} chars`);
  assert.ok(notesSection.endsWith('…'));

  assert.equal(truncateHandoverNotes('short notes'), 'short notes');
  assert.equal(truncateHandoverNotes('中'.repeat(600)).length, 600);
  assert.equal(truncateHandoverNotes('中'.repeat(601)).length, 600);
  assert.ok(prompt.length < 8000);
});

test('buildGoalHandoverRehydrationPrompt handles empty goals gracefully', () => {
  const goal = makeGoal({ phases: [], todos: [], criteria: [], nonGoals: [], assumptions: [], planMd: '' });
  const prompt = buildGoalHandoverRehydrationPrompt(goal, makeSnapshot(''));
  assert.match(prompt, /当前 Phase：无（无阶段或阶段已全部结束）/);
  assert.match(prompt, /（无阶段记录）/);
  assert.match(prompt, /（无未完成 Todo）/);
  assert.match(prompt, /（所有 Criteria 已通过）/);
  assert.match(prompt, /（无战术交接内容）/);
});

test('buildGoalHandoverRehydrationPrompt never embeds planMd or the static contract', () => {
  const longPlan = `# 超长计划\n${'- 很长的计划条目，包含足够多的上下文细节。\n'.repeat(120)}`;
  const longGoal = makeGoal({ planMd: longPlan });
  const prompt = buildGoalHandoverRehydrationPrompt(longGoal, makeSnapshot(''));
  assert.ok(!prompt.includes('# 超长计划'));
  assert.ok(!prompt.includes('很长的计划条目'));
  assert.ok(!prompt.includes('静态权威原文'));
  assert.ok(prompt.length < 4000);
  assert.ok(GOAL_HANDOVER_DEFAULT_PROMPT.includes('不要复述'));
});

/* ============================================================
   BACKWARD-COMPATIBLE PROMPT COMPOSERS
   ============================================================ */

test('existing composer signatures stay byte-compatible when no template is customized', () => {
  const commander = composeCommanderSystemAppend({ project });
  assert.ok(commander.startsWith(COMMANDER_BASE_PROMPT));
  assert.ok(commander.includes('## 当前项目上下文'));

  const withAppend = composeCommanderSystemAppend({ project, customAppend: '追加一条' });
  assert.ok(withAppend.includes('## 用户自定义追加指令\n追加一条'));

  const operator = composeOperatorSystemAppend({ branch: 'sa/op-1', customAppend: '追加两条' });
  assert.ok(operator.includes('当前执行分支：sa/op-1'));
  assert.ok(operator.includes('## 用户自定义追加指令\n追加两条'));
});

test('commander composer uses the configured template without duplicating customAppend', () => {
  const { composer } = makeComposer();
  composer.updateTemplate({
    key: 'commander.interactive',
    mode: 'append',
    customContent: '模板级追加',
  });

  const rendered = composeCommanderSystemAppend({ project, customAppend: '模板级追加', composer });
  assert.equal(rendered.split('模板级追加').length - 1, 1, 'custom content must appear once');

  composer.updateTemplate({
    key: 'commander.interactive',
    mode: 'override',
    customContent: '完全自定义底座',
  });
  const overridden = composeCommanderSystemAppend({ project, composer });
  assert.ok(overridden.startsWith('完全自定义底座'));
  assert.ok(!overridden.includes(COMMANDER_BASE_PROMPT.slice(0, 40)));
});

test('operator composer appends goal guardrails only in Goal mode', () => {
  const plain = composeOperatorSystemAppend({ branch: 'sa/op-1' });
  assert.ok(!plain.includes('sa/goal-'));

  const withGoal = composeOperatorSystemAppend({ branch: 'sa/op-1', goal: makeGoal() });
  assert.ok(withGoal.includes('sa/goal-'));
  assert.ok(withGoal.includes('不擅自修改验收门槛'));
});

test('goal handover / draft / guardrails composers follow their templates', () => {
  const { composer } = makeComposer();
  assert.equal(composeGoalHandoverPrompt(), composer.resolvePrompt('commander.goal_handover'));
  assert.equal(composeGoalDraftPrompt(), composer.resolvePrompt('goal.draft_blueprint'));
  assert.equal(composeGoalOperatorGuardrails(), composer.resolvePrompt('operator.goal_guardrails'));

  composer.updateTemplate({
    key: 'commander.goal_handover',
    mode: 'override',
    customContent: '自定义交接指令',
  });
  assert.equal(composeGoalHandoverPrompt({ composer }), '自定义交接指令');
});

function makeWorkspaceProject(
  workspaceType: Project['workspaceType'],
  repos: Project['repos'] = [],
): Project {
  return { ...project, workspaceType, repos };
}

test('composeCommanderSystemAppend renders workspace topology context per workspace type', () => {
  const single = composeCommanderSystemAppend({
    project: makeWorkspaceProject('single-git', []),
  });
  assert.ok(single.includes('- 项目名称：Super Agent'));
  assert.ok(single.includes('- 仓库路径：/tmp/super-agent'));
  assert.ok(single.includes('- 默认分支：dev'));
  assert.ok(single.includes('- 自动合并：关闭'));
  assert.ok(!single.includes('工作区类型：'));
  assert.ok(!single.includes('多仓协作规则'));
  assert.ok(!single.includes('无 Git 协作规则'));

  // Legacy projects without workspaceType keep the exact single-git output.
  assert.equal(composeCommanderSystemAppend({ project }), single);

  const repos = Array.from({ length: 14 }, (_, index) => ({
    repoId: `svc-${String(index + 1).padStart(2, '0')}`,
    name: `svc-${index + 1}`,
    relPath: `services/svc-${index + 1}`,
    defaultBranch: index === 0 ? 'dev' : 'main',
  }));
  const multi = composeCommanderSystemAppend({
    project: makeWorkspaceProject('multi-git', repos),
  });
  assert.ok(multi.includes('- 工作区类型：multi-git（多 Git 仓库，共 14 个子仓）'));
  assert.ok(multi.includes('  - svc-01: services/svc-1（分支 dev）'));
  assert.ok(multi.includes('  - svc-12: services/svc-12（分支 main）'));
  assert.ok(!multi.includes('  - svc-13:'));
  assert.ok(multi.includes('  - ...等共 14 个'));
  assert.ok(
    multi.includes(
      "- 多仓协作规则：只读调研可共享工作区根目录并行（writeAccess: 'readonly'）；写任务必须传 repoId 锁定单个子仓做独立 worktree 隔离；长程 Goal 需显式指定 baseRepoId。",
    ),
  );

  const multiSmall = composeCommanderSystemAppend({
    project: makeWorkspaceProject('multi-git', repos.slice(0, 3)),
  });
  assert.ok(multiSmall.includes('共 3 个子仓'));
  assert.ok(!multiSmall.includes('...等共'));

  const noGit = composeCommanderSystemAppend({
    project: makeWorkspaceProject('no-git', []),
  });
  assert.ok(noGit.includes('- 工作区类型：no-git（无 Git 普通目录）'));
  assert.ok(
    noGit.includes(
      '- 无 Git 协作规则：只读任务可并行；写任务自动按项目级写锁排队串行执行，系统以外置影子仓库记录 Diff 与回滚，不在用户目录建 .git，也无需执行分支合并；若需长程 Goal 或并发写，引导用户在顶部一键初始化 Git。',
    ),
  );

  const goalRunner = composeGoalRunnerSystemAppend({
    goal: makeGoal(),
    project: makeWorkspaceProject('multi-git', repos.slice(0, 2)),
  });
  assert.ok(goalRunner.includes('- 工作区类型：multi-git（多 Git 仓库，共 2 个子仓）'));
  assert.ok(goalRunner.includes('  - svc-01: services/svc-1（分支 dev）'));
});

test('composeOperatorSystemAppend renders no-git and multi-git workspace context', () => {
  const baseline = composeOperatorSystemAppend({ branch: 'sa/op-1' });
  assert.equal(baseline, `${OPERATOR_BASE_PROMPT}\n\n当前执行分支：sa/op-1`);
  assert.equal(
    composeOperatorSystemAppend({ branch: 'sa/op-1', workspaceType: 'single-git' }),
    baseline,
  );

  const noGitReadonly = composeOperatorSystemAppend({
    branch: 'sa/op-1',
    workspaceType: 'no-git',
    writeAccess: 'readonly',
  });
  assert.ok(noGitReadonly.includes('当前工作区：无 Git 目录（只读任务，勿修改工作区文件）'));
  assert.ok(!noGitReadonly.includes('当前执行分支：'));

  const noGitWrite = composeOperatorSystemAppend({
    branch: 'sa/op-1',
    workspaceType: 'no-git',
    writeAccess: 'write',
  });
  assert.ok(
    noGitWrite.includes(
      '当前工作区：无 Git 目录（已获取独占写锁，请直接就地修改，勿在目录内执行 git init）',
    ),
  );

  const multi = composeOperatorSystemAppend({
    branch: 'sa/op-1',
    workspaceType: 'multi-git',
    repoRelPath: 'services/svc-a',
    writeAccess: 'write',
  });
  assert.ok(multi.includes('当前执行分支：sa/op-1\n目标子仓：services/svc-a'));

  const multiWithoutRepo = composeOperatorSystemAppend({
    branch: 'sa/op-1',
    workspaceType: 'multi-git',
  });
  assert.equal(multiWithoutRepo, baseline);
  assert.ok(!multiWithoutRepo.includes('目标子仓：'));
});

test('OPERATOR_BASE_PROMPT encodes layered reading and halfway research convergence', () => {
  for (const anchor of [
    '按内容类型分层读取',
    '代码文件先用 rg/目录定位行号',
    '非代码/大文档',
    '长 Markdown、CSV、日志、PDF、Office 等',
    '目录/标题/表头与首尾片段',
    '只抽取相关段落',
    '撑爆上下文',
    '调研/汇总类任务在步数预算过半前收束探索',
    '结构化结论落盘到指定报告文件',
    '避免步数耗尽无产出',
  ]) {
    assert.ok(OPERATOR_BASE_PROMPT.includes(anchor), `missing operator strategy: ${anchor}`);
  }
});

test('createDefaultPromptComposer is isolated from other instances', () => {
  const one = createDefaultPromptComposer();
  const two = createDefaultPromptComposer();
  one.updateTemplate({ key: 'goal.draft_blueprint', mode: 'override', customContent: 'only in one' });
  assert.equal(two.resolvePrompt('goal.draft_blueprint'), composerDefault('goal.draft_blueprint'));
});

function composerDefault(key: Parameters<PromptComposer['resolvePrompt']>[0]): string {
  return createDefaultPromptComposer().resolvePrompt(key);
}

/* ============================================================
   ROUTES
   ============================================================ */

test('GET /api/prompts/templates returns all five templates', async () => {
  const { composer } = makeComposer();
  const app = createPromptTemplateRoutes({ composer });
  const { res, json } = await requestJson(app, '/api/prompts/templates', 'GET');
  assert.equal(res.status, 200);
  const templates = json.templates as Array<Record<string, unknown>>;
  assert.equal(templates.length, 5);
  assert.deepEqual(
    templates.map((t) => t.key),
    [...PROMPT_TEMPLATE_KEYS],
  );
  for (const template of templates) {
    assert.equal(typeof template.defaultContent, 'string');
    assert.equal(template.mode, 'append');
    assert.equal(template.isCustomized, false);
  }
});

test('PUT /api/prompts/templates/:key updates, echoes both template and templates, and fires onUpdated', async () => {
  const { composer } = makeComposer();
  const updates: Array<Array<Record<string, unknown>>> = [];
  const app = createPromptTemplateRoutes({
    composer,
    onUpdated: (templates) => updates.push(templates as unknown as Array<Record<string, unknown>>),
  });

  const { res, json } = await requestJson(app, '/api/prompts/templates/operator.goal_guardrails', 'PUT', {
    mode: 'append',
    customContent: '追加：报告需含命令输出。',
  });
  assert.equal(res.status, 200);
  const template = json.template as Record<string, unknown>;
  assert.equal(template.key, 'operator.goal_guardrails');
  assert.equal(template.mode, 'append');
  assert.equal(template.customContent, '追加：报告需含命令输出。');
  assert.equal(template.isCustomized, true);

  const templates = json.templates as Array<Record<string, unknown>>;
  assert.equal(templates.length, 5);
  const reflected = templates.find((t) => t.key === 'operator.goal_guardrails');
  assert.equal(reflected?.customContent, '追加：报告需含命令输出。');

  assert.equal(updates.length, 1);
  assert.equal(updates[0].length, 5);

  // The body's `key` is ignored in favour of the path param.
  const other = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint', 'PUT', {
    key: 'commander.goal_runner',
    mode: 'override',
    customContent: 'override draft',
  });
  assert.equal(other.res.status, 200);
  assert.equal((other.json.template as Record<string, unknown>).key, 'goal.draft_blueprint');
  assert.equal(composer.getTemplate('goal.draft_blueprint').mode, 'override');
  assert.equal(composer.getTemplate('commander.goal_runner').mode, 'append');
});

test('PUT/POST reject unknown template keys and malformed bodies with 400', async () => {
  const { composer } = makeComposer();
  let updates = 0;
  const app = createPromptTemplateRoutes({ composer, onUpdated: () => (updates += 1) });

  const badKey = await requestJson(app, '/api/prompts/templates/not.a.key', 'PUT', {
    mode: 'append',
    customContent: 'x',
  });
  assert.equal(badKey.res.status, 400);
  assert.match(String(badKey.json.error), /未知的提示词模板 key/);

  const badMode = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint', 'PUT', {
    mode: 'replace',
    customContent: 'x',
  });
  assert.equal(badMode.res.status, 400);

  const missingContent = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint', 'PUT', {
    mode: 'append',
  });
  assert.equal(missingContent.res.status, 400);

  const badReset = await requestJson(app, '/api/prompts/templates/nope/reset', 'POST');
  assert.equal(badReset.res.status, 400);

  const badPreview = await requestJson(app, '/api/prompts/templates/nope/preview', 'POST', {});
  assert.equal(badPreview.res.status, 400);

  const badPreviewMode = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint/preview', 'POST', {
    mode: 'nope',
  });
  assert.equal(badPreviewMode.res.status, 400);

  const brokenJson = await app.request('/api/prompts/templates/goal.draft_blueprint', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(brokenJson.status, 400);

  assert.equal(updates, 0, 'onUpdated must not fire on rejected requests');
});

test('POST /api/prompts/templates/:key/reset restores the default and fires onUpdated', async () => {
  const { composer } = makeComposer();
  let updates = 0;
  const app = createPromptTemplateRoutes({ composer, onUpdated: () => (updates += 1) });

  await requestJson(app, '/api/prompts/templates/commander.goal_handover', 'PUT', {
    mode: 'override',
    customContent: 'custom',
  });
  assert.equal(composer.resolvePrompt('commander.goal_handover'), 'custom');

  const { res, json } = await requestJson(app, '/api/prompts/templates/commander.goal_handover/reset', 'POST');
  assert.equal(res.status, 200);
  const template = json.template as Record<string, unknown>;
  assert.equal(template.mode, 'append');
  assert.equal(template.customContent, '');
  assert.equal(template.isCustomized, false);
  assert.equal(composer.resolvePrompt('commander.goal_handover'), template.defaultContent);
  assert.equal(updates, 2);
  assert.equal((json.templates as unknown[]).length, 5);
});

test('POST /api/prompts/templates/:key/preview returns the effective preview for drafts and current state', async () => {
  const { composer } = makeComposer();
  const app = createPromptTemplateRoutes({ composer });

  // No body → preview of the currently stored state.
  const current = await requestJson(app, '/api/prompts/templates/commander.goal_runner/preview', 'POST');
  assert.equal(current.res.status, 200);
  assert.equal(current.json.key, 'commander.goal_runner');
  assert.equal(current.json.mode, 'append');
  assert.equal(current.json.effectivePrompt, composer.resolvePrompt('commander.goal_runner'));
  assert.equal(
    current.json.charCount,
    String(current.json.effectivePrompt).length,
  );
  assert.ok(Number(current.json.estimatedTokens) > 0);

  // With a draft → preview reflects the draft and persists nothing.
  const draft = await requestJson(app, '/api/prompts/templates/commander.goal_runner/preview', 'POST', {
    mode: 'override',
    customContent: '草稿指令',
  });
  assert.equal(draft.res.status, 200);
  assert.equal(draft.json.effectivePrompt, '草稿指令');
  assert.equal(draft.json.mode, 'override');
  assert.equal(composer.getTemplate('commander.goal_runner').customContent, '');

  const grown = await requestJson(app, '/api/prompts/templates/commander.goal_runner/preview', 'POST', {
    mode: 'append',
    customContent: '追加一段用于推高 token 估算的内容。'.repeat(5),
  });
  assert.ok(
    Number(grown.json.estimatedTokens) > Number(current.json.estimatedTokens),
    'appending content must increase estimated tokens',
  );
  assert.ok(Number(grown.json.charCount) > Number(current.json.charCount));
});

test('routes work against a SuperAgentDb-backed app_settings table', async () => {
  // Lazy import keeps this suite resilient if node:sqlite is unavailable.
  const { SuperAgentDb } = await import('../src/db.js');
  const db = new SuperAgentDb(':memory:');
  const storage: PromptTemplateStorage = {
    getSetting: (key) => db.getSetting(key) || null,
    setSetting: (key, value) => db.setSetting(key, value),
  };
  db.setSetting('commander_custom_prompt', '旧键里的追加内容');

  const composer = new PromptComposer(storage);
  assert.equal(composer.getTemplate('commander.interactive').customContent, '旧键里的追加内容');

  const app = createPromptTemplateRoutes({ composer });
  const { res } = await requestJson(app, '/api/prompts/templates/commander.goal_runner', 'PUT', {
    mode: 'override',
    customContent: '落库的自定义内容',
  });
  assert.equal(res.status, 200);

  // Re-load from the DB: the persisted record must survive a fresh composer.
  const reloaded = new PromptComposer(storage);
  assert.equal(reloaded.getTemplate('commander.goal_runner').mode, 'override');
  assert.equal(reloaded.resolvePrompt('commander.goal_runner'), '落库的自定义内容');
  assert.ok(reloaded.getTemplate('commander.goal_runner').updatedAt);
});
