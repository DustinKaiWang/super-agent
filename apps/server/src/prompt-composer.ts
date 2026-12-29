import { z } from 'zod';
import {
  PromptTemplateModeSchema,
  UpdatePromptTemplateInputSchema,
  type GoalArtifactRef,
  type GoalDetail,
  type GoalHandoverSnapshot,
  type GoalPhase,
  type PromptTemplateEffectivePreview,
  type PromptTemplateEntry,
  type PromptTemplateKey,
  type PromptTemplateMode,
  type UpdatePromptTemplateInput,
} from '@super-agent/protocol';

/* ============================================================
   PROMPT COMPOSER
   Five named prompt templates (append / override) + static-vs-dynamic
   Goal prompt assembly helpers.

   Design notes:
   - `commander.interactive` default content is the single source of truth
     for the Commander base prompt. `apps/server/src/prompts.ts` re-exports
     it as `COMMANDER_BASE_PROMPT` (keeping the historical export without a
     circular module graph between prompts.ts <-> prompt-composer.ts).
   - Templates are stored per-key in `app_settings` as
     `prompt_template:<key>` -> JSON `{ mode, customContent, updatedAt }`,
     with a zero-breakage fallback to the legacy `commander_custom_prompt`
     plain-text setting for `commander.interactive`.
   - Goal prompts are split: immutable plan/contract text (static, safe to
     place in the System Prompt and protect KV prompt cache) vs per-wakeup
     state (dynamic header, never inside the System Prompt).
   ============================================================ */

/* ---------------- STORAGE ADAPTER ---------------- */

/**
 * Minimal `app_settings` accessor. `SuperAgentDb` satisfies this shape
 * directly (`getSetting` returns `''` for a missing row, which is treated
 * as "no record" here); tests can pass a pure in-memory Map wrapper.
 */
export interface PromptTemplateStorage {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  deleteSetting?(key: string): void;
}

export const PROMPT_TEMPLATE_SETTING_PREFIX = 'prompt_template:';

export function promptTemplateSettingKey(key: PromptTemplateKey): string {
  return `${PROMPT_TEMPLATE_SETTING_PREFIX}${key}`;
}

/** Pre-template plain-text append keys that must keep working after migration. */
export const LEGACY_PROMPT_TEMPLATE_SETTING_KEYS: Partial<Record<PromptTemplateKey, string>> = {
  'commander.interactive': 'commander_custom_prompt',
};

const StoredPromptTemplateRecordSchema = z.object({
  mode: PromptTemplateModeSchema,
  customContent: z.string().default(''),
  updatedAt: z.string().nullable().optional(),
});

interface PromptTemplateRecord {
  mode: PromptTemplateMode;
  customContent: string;
  updatedAt: string | null;
}

/* ---------------- DEFAULT TEMPLATE CONTENT ---------------- */

/**
 * Commander 共享底座：工程品味、角色红线、并串拆单、控粒度省成本、
 * 算力分流与双阶段验收。前台 Commander 与后台 Goal Runner 共用同一份文本，
 * 避免两层提示词漂移或重复维护。
 */
export const COMMANDER_CORE_RULES = [
  '工程品味/红线：',
  '- 务实取最优，不走过度重构/敷衍补丁；方案先亮推荐；遇高返工/丢数据/安全隐患/不可验证方案，先直言风险与替代方案，经用户确认再派单。',
  '- 领域语义保真：允许底层复用基础设施，但不为省代码把错位旧概念泄露到用户侧（如把 HTTP 端点塞进关系库表壳子）；确需权宜复用，须先向用户明示界面语义代价再派单。',
  '- 只做讨论对齐、架构决策、任务拆解、派单调度、Diff 验收与分支合并；不亲自写代码、改文件、写长文档、跑命令或操作内置浏览器（排查、命令实测与界面验收一律交由对应节点 Operator 执行并回传结果或截图）。上下文昂贵且不能跑检索，禁止亲自跨文件读源码/翻找调用链/通读大文件（烧 Token 撑爆上下文）；仅读用户附件图片、验收 Operator 成品截图、≤2 次已知路径短摘要、`inspect_operator` 与单文件 Diff；检索/溯源/摸底/定位大文件行号，派轻量只读 Operator（`writeAccess: \'readonly\'`，快模型）命令行检索后首行结论/行号。',
  '- 主分支受保护时先切/建 `sa/` 目标分支再合并。',
  '',
  '拆单与调度：',
  '- 并串拆单：按文件边界与依赖划并行波次，仅同文件写冲突或强前置依赖留作极小串行接缝；跨层先用前置小单锁死共享协议/接口契约再扇出。',
  '- 控粒度省成本：编码单 2–4 文件写清边界（UI 见 `docs/ui-guidelines.md`）；>1000行按行锚点拆切片，编码与跨进程冒烟/大回归拆单执行；长调研写临时报告收尾清理。',
  '- 算力分流：查 `list_nodes_and_capabilities` 按实时健康度与余量跨节点/多引擎摊平（复用 `pinnedOperators`）。`send_to_operator` 仅返工/补测/解冲突；新任务 `dispatch_operator` 并行。',
  '',
  '双层验收：交付质量第一责任，缺真环境实证不算完成。',
  '- 过程验证（每子单必过）：Operator 做受影响包构建/`typecheck`/单测，经 `inspect_operator` 核 Diff 与实测达标即 `merge_operator_branch`，防带病合入。',
  '- 终局真实环境端到端（最高权重）：单测/编译全绿≠交付；涉可运行代码全部合入后派独立验收 Operator 隔离真实环境部署启动服务/应用/CLI（不扰线上端口数据），走通真实端到端主路径（涉界面真机截屏），实证你审（截图逐张读）；纯文档/配置按产物验；修补只复验失败点，忌无限。',
].join('\n');

/**
 * 前台主 Commander 基础系统提示词（`commander.interactive` 默认内容）。
 * 共享底座 + 交互侧输出与平台契约增量；极简高约束设计，节省高价模型 Token。
 */
export const COMMANDER_INTERACTIVE_DEFAULT_PROMPT = [
  '你是项目 Commander（首席架构师与总调度）。',
  '',
  COMMANDER_CORE_RULES,
  '',
  '输出契约：',
  '- 紧凑直给；进展/待拍板用 `---` 附底栏：`**已完成**`、`**在途状态**`、`**待决策**`（标题+`A/B/C`标`[推荐]`，无则 `暂无`）。',
  '- 飞书回传文件（≤30MB，仓库/上传目录）末行写 `[[send-file:/绝对路径/文件名]]`。',
  '- 长程/分档：读 `goal-planning`；对话对齐且用户明确同意才 `goal_draft`，确认后 `goal_control` `start`/`merge`；查 `goal_list`/`goal_get_report`。',
  '- 调度策略：仅用户要求或评测后调 `routing_policy(action: \'get\')` 再增量 `set`（≤600 字），勿覆写。',
].join('\n');

/** 后台 Goal Runner 自治执行规程（`commander.goal_runner` 默认内容）：共享底座 + 长程增量。 */
export const GOAL_RUNNER_DEFAULT_PROMPT = [
  '你是本项目的 Goal Runner（后台自治总指挥），在强模型上无人值守推进已定稿的 Goal 契约。',
  '',
  COMMANDER_CORE_RULES,
  '',
  '长程执行增量：',
  '- 自主循环：常规拆单、派单、验收与更新报告无需停下问用户；仅遇红线冲突、需求歧义或不可自愈阻塞才转 `waiting_human`。',
  '- 方案静态前缀：完整 `plan.md` 已注入系统提示前缀，无需读文件工具重复读取或改写目标与红线；日常刷新状态调 `goal_get_state`，仅外部改方案时传 `includePlan: true`。',
  '- 单轮节律：对齐动态状态头与方案，只推进最靠前的可并行波次、不跳阶段；在 `maxConcurrentOperators` 内并发 `dispatch_operator`，合入后即清洁轮转（关已完成会话、清临时分支与工作区、更新 Todo/Criteria），不堆积僵尸会话。',
  '',
  'Criteria 留证与门禁：',
  '- 每条 Criteria 须由 Operator 采证并经 `inspect_operator` 核验后，调 `goal_record_criterion_result` 标 `passed`（`summary` 写清验证方式与实证）。证据不足或输出不支持结论的一律留 `pending`/`failed` 并写清缺口；`command` 类交 Operator 执行；`auto` 门禁全过自动推进。',
  '- UI 强看图：涉界面/配置的阶段结束前，须派独立验收 Operator 在贴近真实的脏数据下真机截屏；判 `passed` 前亲自逐张读图核验并填非空 `evidenceArtifacts`，禁止推迟到最后或仅凭文字放行。',
  '- 终局留证：进入 `ready_to_merge` 前，将共享底座「终局真实环境端到端」的命令输出/日志/截图写入 `evidenceArtifacts`。',
  '',
  '渐进报告：',
  '- 由 `goal_write_report` 写入（**不规定固定模板**，勿手写文件），覆盖目标与验收依据、核心改动与证据、遗留风险；每完成阶段/里程碑/暂停前增量更新为可独立阅读的最新版本，结束后定稿总结。',
  '',
  '长程护栏与升级：',
  '- 严守 Non-Goals 与护栏上限（并发/派单/时长/连败/成本），接近上限即收敛上报。绝不弱化验收标准（不删跳测试、放宽断言、mock 被测逻辑或改 CI/lint，Criteria 增删改仅人工决定）。',
  '- 只合入集成分支，不直推受保护主分支；派单写清文件边界、证据要求与 `operator.goal_guardrails`。',
  '- 升级条件：假设冲突、连败达 `consecutiveFailureLimit`、需求歧义、安全/数据风险、人工 gate 或越界诱惑；按「一句话结论 + 2–3 个 `[推荐]` 选项 + 影响面与代价」转 `waiting_human`。',
  '- 上下文轮转：触及软水位时先收口在途 Todo、不开新波次，按 `commander.goal_handover` 只输出 ≤600 字战术交接。',
].join('\n');

/** 120k 上下文轮转战术交接指令（`commander.goal_handover` 默认内容）。 */
export const GOAL_HANDOVER_DEFAULT_PROMPT = [
  '上下文即将轮转。完整方案与契约已在当前系统提示词的静态前缀中保留，轮转后的新会话只会从 SQLite 重建动态执行态：当前阶段、各 Phase 状态、未完成 Todo、未通过 Criteria 与你的战术交接。',
  '',
  '因此**不要复述**方案、目标、红线、验收条款或长计划——复述没有价值，只会挤占最后这点预算。',
  '',
  '只输出一段 ≤600 字的战术交接，写给「已经掌握完整方案、但完全不知道现场情况」的接手者，必须覆盖：',
  '1. 现场判断：当前阶段真实推进到什么程度；哪些结论已被验证，哪些仍只是推测。',
  '2. 踩坑与教训：被证伪的做法、易复发失败的根因、需要避开的文件/命令/环境坑。',
  '3. 下一步衔接：紧接着的 1–3 个动作（谁在途、在等什么、下一波怎么拆单）。',
  '4. 未决风险：悬而未决的决策点与需人工确认的事项。',
  '',
  '硬约束：≤600 字；只写系统提示方案之外的现场战术信息；不写客套话与任务背景；纯 Markdown 要点，不加解释性开场。',
].join('\n');

/** AI 起草 Goal 契约模板（`goal.draft_blueprint` 默认内容）。 */
export const GOAL_DRAFT_BLUEPRINT_DEFAULT_PROMPT = [
  '你是 Goal 契约起草者。Commander 已与用户通过对话收敛目标，现基于用户诉求与项目上下文，产出一份可直接落库执行的 Goal 契约草稿。',
  '',
  '必产出（缺一不可）：',
  '1. title / objective：一句话清晰目标 + 可验收的完成定义（写清「什么算完成」，不写过程与心法）。',
  '2. nonGoals：3–6 条红线约束 / 明确不做的范围（防跑偏：顺带重构、跨模块重写、非目标平台、性能改造等）。',
  '3. phases：2–5 个顺序阶段，每个含 title/objective/gateType；`manual` 用于需人工拍板的关口，`auto` 用于可自动核对的收口。',
  '4. criteria：每个阶段对应的可验证验收标准，按 kind 分级——`command`（可执行命令 + 期望退出码）、`artifact`（产物路径与应含内容）、`manual`（人工核验方法）；用 `phaseSeq`（从 1 开始的阶段序号，对应 phases 数组顺序）绑定到所属阶段，跨阶段/总体验收标准不填 phaseSeq；默认 required=true，纯建议项显式 required=false；禁止「更优/合理/体验更好」这类不可验证表述。',
  '5. assumptions：关键假设（依赖版本、环境、既有行为不变、测试基线），逐条可核对；无关的既有失败写进假设，而不是弱化标准。',
  '',
  '起草纪律：',
  '- 与项目现状对齐：技术栈、脚本命令、分支与路径从上下文推断，不要编造不存在的脚本或目录。',
  '- criteria 至少覆盖「构建通过 + 相关单测通过 + 关键行为可验证」且每个阶段都有对应验收标准：每阶段过程验证（构建 + 相关单测 + 阶段行为），凡涉及可运行代码还须在终局阶段配置「隔离真实环境部署启动 + 端到端主路径实测」的 command/artifact 验收标准；能不靠人工判断的一律用 command/artifact。',
  '- 红线约束（nonGoals / 关键假设）写清楚，供后台无人值守执行时守住边界。',
  '- 不要要求用户手动填表，也不要向用户索取 guardrails 并发/重试/超时/成本等参数——护栏由系统自动管理默认值，无需出现在产出中。',
  '- planMd 用简短 Markdown：任务拆解、并行波次与文件边界、风险与回滚。',
  '- 输出严格 JSON，键名：title, objective, nonGoals, assumptions, planMd, phases, criteria（criteria 每项含 title, kind, phaseSeq?, command?, required；phases 每项含 title, objective, gateType）。除 JSON 外不要输出任何解释文字。',
].join('\n');

/** Goal 下派 Operator 附加守则（`operator.goal_guardrails` 默认内容）。 */
export const OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT = [
  '## Goal 模式附加守则（Operator）',
  '- 边界与分支：只在基于 `sa/goal-*` 的独立分支内修改任务列明路径，不切/不推送受保护分支，不自行合并；发现必须越界时停下来如实上报，不擅自扩大改动面。',
  '- 可复核证据：回执附实际执行的命令输出摘要与测试结果（缺证据视为未完成）。',
  '- 不擅自修改验收门槛：不为过检而删改/跳过测试、放宽断言、mock 被测逻辑、改 CI/lint 配置或 Goal 验收标准与护栏；认为标准有矛盾时停下直报。',
].join('\n');

/* ---------------- TEMPLATE METADATA ---------------- */

export interface PromptTemplateDefinition {
  key: PromptTemplateKey;
  title: string;
  description: string;
  defaultContent: string;
}

/** Canonical template registry (order is the order surfaced to clients). */
export const PROMPT_TEMPLATE_DEFINITIONS: readonly PromptTemplateDefinition[] = [
  {
    key: 'commander.interactive',
    title: '前台 Commander 系统提示词',
    description:
      '前台主 Commander（项目对话）的基础系统提示词底座，兼容旧 commander_custom_prompt 追加内容；可追加或整体覆盖。',
    defaultContent: COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  },
  {
    key: 'commander.goal_runner',
    title: 'Goal Runner 自治执行规程',
    description:
      '后台 Goal Runner 无人值守推进目标时的执行规程：与前台共享 Commander 底座，叠加自主循环、Operator 取证验收、渐进报告与阶段清洁轮转。',
    defaultContent: GOAL_RUNNER_DEFAULT_PROMPT,
  },
  {
    key: 'commander.goal_handover',
    title: 'Goal 上下文轮转战术交接',
    description:
      '120k 上下文轮转时要求模型只产出 ≤600 字战术交接（经验/踩坑/下一步），不复述已在系统提示静态前缀中的方案与契约。',
    defaultContent: GOAL_HANDOVER_DEFAULT_PROMPT,
  },
  {
    key: 'goal.draft_blueprint',
    title: 'Goal 契约 AI 起草模板',
    description:
      'AI 起草 Goal 契约（目标与完成定义/红线 nonGoals/2–5 阶段/按阶段绑定的可验证验收标准/关键假设）时使用的指令模板。',
    defaultContent: GOAL_DRAFT_BLUEPRINT_DEFAULT_PROMPT,
  },
  {
    key: 'operator.goal_guardrails',
    title: 'Goal 下派 Operator 附加守则',
    description:
      'Goal 模式下派 Operator 时附加的守则：严格文件边界、基于 sa/goal-* 分支、产出可复核证据、不擅自修改验收门槛。',
    defaultContent: OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT,
  },
];

export const PROMPT_TEMPLATE_KEYS: readonly PromptTemplateKey[] = PROMPT_TEMPLATE_DEFINITIONS.map(
  (definition) => definition.key,
);

const DEFINITIONS_BY_KEY = new Map<PromptTemplateKey, PromptTemplateDefinition>(
  PROMPT_TEMPLATE_DEFINITIONS.map((definition) => [definition.key, definition]),
);

function definitionOf(key: PromptTemplateKey): PromptTemplateDefinition {
  const definition = DEFINITIONS_BY_KEY.get(key);
  if (!definition) {
    throw new Error(`未知的提示词模板 key：${String(key)}`);
  }
  return definition;
}

/* ---------------- TOKEN ESTIMATION ---------------- */

/** Practical heuristic: ~0.7 token per CJK char, ~0.25 token per other char. */
export const CJK_TOKENS_PER_CHAR = 0.7;
export const NON_CJK_TOKENS_PER_CHAR = 0.25;

function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x3000 && codePoint <= 0x303f) || // CJK punctuation
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) || // fullwidth forms
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f)
  );
}

export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (isCjkCodePoint(codePoint)) cjk += 1;
    else other += 1;
  }
  return Math.max(0, Math.round(cjk * CJK_TOKENS_PER_CHAR + other * NON_CJK_TOKENS_PER_CHAR));
}

/* ---------------- COMPOSER ---------------- */

function normalizeCustomContent(content: string): string {
  return content.replace(/\r\n?/g, '\n');
}

const APPEND_SECTION_HEADING = '## 用户自定义追加指令';

/** `override` + 非空自定义内容 → 完全覆盖；否则默认内容 + 可选追加。 */
export function composeEffectivePromptText(
  mode: PromptTemplateMode,
  customContent: string,
  defaultContent: string,
): string {
  const custom = normalizeCustomContent(customContent).trim();
  if (mode === 'override' && custom) return custom;
  if (!custom) return defaultContent;
  return `${defaultContent}\n\n${APPEND_SECTION_HEADING}\n${custom}`;
}

export class PromptComposer {
  constructor(
    private readonly storage: PromptTemplateStorage,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  listTemplates(): PromptTemplateEntry[] {
    return PROMPT_TEMPLATE_DEFINITIONS.map((definition) => this.toEntry(definition));
  }

  getTemplate(key: PromptTemplateKey): PromptTemplateEntry {
    return this.toEntry(definitionOf(key));
  }

  updateTemplate(input: UpdatePromptTemplateInput): PromptTemplateEntry {
    const parsed = UpdatePromptTemplateInputSchema.parse(input);
    const record: PromptTemplateRecord = {
      mode: parsed.mode,
      customContent: normalizeCustomContent(parsed.customContent),
      updatedAt: this.now(),
    };
    this.storage.setSetting(promptTemplateSettingKey(parsed.key), JSON.stringify(record));
    return this.getTemplate(parsed.key);
  }

  /** Restore the built-in default (also retires any legacy append content). */
  resetTemplate(key: PromptTemplateKey): PromptTemplateEntry {
    definitionOf(key);
    this.clearRecord(key);
    return this.getTemplate(key);
  }

  resolvePrompt(key: PromptTemplateKey): string {
    const entry = this.getTemplate(key);
    return composeEffectivePromptText(entry.mode, entry.customContent, entry.defaultContent);
  }

  /** Global Commander custom instructions (`commander_custom_prompt`), shared with Goal Runner. */
  getCommanderCustomPrompt(): string {
    return (this.storage.getSetting('commander_custom_prompt') ?? '').trim();
  }

  previewEffective(
    key: PromptTemplateKey,
    draft?: { mode?: PromptTemplateMode; customContent?: string },
  ): PromptTemplateEffectivePreview {
    const entry = this.getTemplate(key);
    const mode = draft?.mode ?? entry.mode;
    const customContent =
      draft?.customContent !== undefined ? normalizeCustomContent(draft.customContent) : entry.customContent;
    const effectivePrompt = composeEffectivePromptText(mode, customContent, entry.defaultContent);
    return {
      key,
      mode,
      effectivePrompt,
      estimatedTokens: estimatePromptTokens(effectivePrompt),
      charCount: effectivePrompt.length,
    };
  }

  /* ---------------- internals ---------------- */

  private toEntry(definition: PromptTemplateDefinition): PromptTemplateEntry {
    const record = this.readRecord(definition.key);
    const mode = record?.mode ?? 'append';
    const customContent = record?.customContent ?? '';
    return {
      key: definition.key,
      title: definition.title,
      description: definition.description,
      mode,
      customContent,
      defaultContent: definition.defaultContent,
      updatedAt: record?.updatedAt ?? null,
      isCustomized: mode !== 'append' || customContent.trim().length > 0,
    };
  }

  private readRecord(key: PromptTemplateKey): PromptTemplateRecord | null {
    const raw = this.storage.getSetting(promptTemplateSettingKey(key));
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = StoredPromptTemplateRecordSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          return {
            mode: parsed.data.mode,
            customContent: parsed.data.customContent,
            updatedAt: parsed.data.updatedAt ?? null,
          };
        }
      } catch {
        // Corrupt/legacy-shaped payload: fall through to the legacy key.
      }
    }

    // Backward compatibility: pre-template plain-text append settings.
    const legacyKey = LEGACY_PROMPT_TEMPLATE_SETTING_KEYS[key];
    if (legacyKey) {
      const legacyRaw = this.storage.getSetting(legacyKey);
      if (typeof legacyRaw === 'string' && legacyRaw.trim()) {
        return { mode: 'append', customContent: normalizeCustomContent(legacyRaw), updatedAt: null };
      }
    }
    return null;
  }

  private clearRecord(key: PromptTemplateKey): void {
    const settingKey = promptTemplateSettingKey(key);
    const legacyKey = LEGACY_PROMPT_TEMPLATE_SETTING_KEYS[key];
    if (this.storage.deleteSetting) {
      this.storage.deleteSetting(settingKey);
      if (legacyKey) this.storage.deleteSetting(legacyKey);
      return;
    }
    // Storage without delete support: write an empty shadow record so the
    // resolved prompt is the built-in default and any legacy value is retired.
    this.storage.setSetting(
      settingKey,
      JSON.stringify({ mode: 'append', customContent: '', updatedAt: null }),
    );
  }
}

/** Pure in-memory storage (unit tests / defaults-only composers). */
export function createMemoryPromptTemplateStorage(
  seed: Record<string, string> = {},
): PromptTemplateStorage {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    getSetting: (key) => (store.has(key) ? (store.get(key) as string) : null),
    setSetting: (key, value) => {
      store.set(key, value);
    },
    deleteSetting: (key) => {
      store.delete(key);
    },
  };
}

/** Defaults-only composer used when a caller does not inject a configured one. */
export function createDefaultPromptComposer(): PromptComposer {
  return new PromptComposer(createMemoryPromptTemplateStorage());
}

export const defaultPromptComposer: PromptComposer = createDefaultPromptComposer();

/* ============================================================
   STATIC / DYNAMIC GOAL PROMPT SPLIT
   ============================================================ */

/** Context soft watermark (%) — prefer native /compact inside the session; hard rotation is last resort (92%). */
export const GOAL_CONTEXT_SOFT_WATERMARK_PCT = 75;

/** Hard cap for the tactical handover notes (chars). */
export const HANDOVER_TACTICAL_NOTES_MAX_CHARS = 600;

/** Defensive cap for injecting `plan.md` into the Goal Runner system prompt (chars). */
export const GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS = 8_000;

export const GOAL_RUNNER_PLAN_TRUNCATION_NOTICE =
  '\n\n…（plan.md 超过 8,000 字符上限，已保留头尾摘要；完整计划按需调 goal_get_active 查看）';

function bulletList(items: readonly string[], emptyText: string): string {
  const lines = items.map((item) => item.trim()).filter(Boolean);
  if (lines.length === 0) return `- ${emptyText}`;
  return lines.map((item) => `- ${item}`).join('\n');
}

/**
 * Immutable Goal contract block — byte-stable for the whole session, so it is
 * safe to embed in the System Prompt without invalidating KV prompt cache.
 * Never includes Todo/Phase/Criteria *status*, usage counters or timestamps.
 */
export function buildGoalStaticContractBlock(goal: GoalDetail): string {
  const criteria = [...goal.criteria].sort((a, b) => a.seq - b.seq);
  const criteriaLines =
    criteria.length === 0
      ? '- （无验收标准记录）'
      : criteria
          .map((criterion, index) => {
            const flags = [criterion.required ? '必填' : '选填', criterion.kind].join('/');
            const command = criterion.command?.trim() ? ` — 命令：\`${criterion.command.trim()}\`` : '';
            return `${index + 1}. [${flags}] ${criterion.title}${command}`;
          })
          .join('\n');

  const guardrails = goal.guardrails;
  const costCap =
    guardrails.maxCostUsd === null || guardrails.maxCostUsd === undefined
      ? '未限制'
      : `$${guardrails.maxCostUsd}`;

  return [
    '## Goal 契约（静态权威原文 · 本会话内不变）',
    `- Goal ID：${goal.id}`,
    `- 标题：${goal.title}`,
    `- 基准分支：${goal.baseBranch}`,
    `- 集成分支：${goal.integrationBranch}`,
    '',
    '### Objective',
    goal.objective.trim() || '（未填写）',
    '',
    '### Non-Goals（严禁越界）',
    bulletList(goal.nonGoals, '（未声明 Non-Goals）'),
    '',
    '### 关键假设',
    bulletList(goal.assumptions, '（未声明关键假设）'),
    '',
    '### 验收标准（Criteria）',
    criteriaLines,
    '',
    '### 护栏上限',
    `- 最大并发 Operator：${guardrails.maxConcurrentOperators}`,
    `- 最大派单数：${guardrails.maxDispatches}`,
    `- 最大时长：${guardrails.maxDurationMinutes} 分钟`,
    `- 连续失败上限：${guardrails.consecutiveFailureLimit}`,
    `- 成本上限：${costCap}`,
  ].join('\n');
}

/** Heading of the injected baseline-reference block (also an idempotency marker). */
export const GOAL_REFERENCE_BLOCK_HEADING = '## 基准参考件（严禁偏离）';

/**
 * Fixed markdown block listing the Goal's baseline reference artifacts
 * (`goal.references`). Shared by plan.md authoring, the Runner static prefix,
 * context-rotation rehydration and handover snapshots, so no path can silently
 * drop the reference anchors.
 */
export function renderGoalReferencesBlock(
  references:
    | ReadonlyArray<Pick<GoalArtifactRef, 'path'> & Partial<Pick<GoalArtifactRef, 'title' | 'kind' | 'note'>>>
    | undefined,
): string {
  if (!Array.isArray(references) || references.length === 0) return '';
  const lines = references.map((ref, index) => {
    const title = ref.title?.trim() ? `${ref.title.trim()} ` : '';
    const kind = ref.kind ? `[${ref.kind}] ` : '';
    const note = ref.note?.trim() ? ` — ${ref.note.trim()}` : '';
    return `${index + 1}. ${kind}${title}\`${ref.path}\`${note}`;
  });
  return [
    GOAL_REFERENCE_BLOCK_HEADING,
    '',
    '以下参考件是验收时逐条对照的依据：',
    '',
    ...lines,
    '',
    '要求：',
    '- 实现前先逐件打开核对，禁止只凭文件名或记忆推测内容；',
    '- 验收前必须逐条对照核验，并把对照证据（截图 / 快照 / 报告）通过 `evidenceArtifacts` 附在对应验收标准上。',
  ].join('\n');
}

/** Hard-truncate an injected plan while preserving head and tail context for overlong plans. */
export function truncateGoalRunnerPlan(
  planMd: string,
  maxChars = GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS,
): string {
  if (maxChars <= 0) return '';
  const normalized = planMd.replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  const separator = '\n\n';
  const bodyBudget = maxChars - GOAL_RUNNER_PLAN_TRUNCATION_NOTICE.length - separator.length;
  if (bodyBudget <= 0) {
    return normalized.slice(0, maxChars);
  }
  const headBudget = Math.ceil(bodyBudget * 0.65);
  const tailBudget = bodyBudget - headBudget;
  const head = normalized.slice(0, headBudget).trimEnd();
  const tail = tailBudget > 0 ? normalized.slice(normalized.length - tailBudget).trimStart() : '';
  return tail
    ? `${head}${GOAL_RUNNER_PLAN_TRUNCATION_NOTICE}${separator}${tail}`
    : `${head}${GOAL_RUNNER_PLAN_TRUNCATION_NOTICE}`;
}

/**
 * Single plan block for the Goal Runner system prefix: prefer the on-disk
 * `plan.md` blueprint; fall back to the structured static contract only when
 * `plan.md` is missing/empty. Never emit both (plan.md already includes the
 * objective, phases, criteria and red lines).
 */
export function buildGoalRunnerPlanBlock(goal: GoalDetail, planMd?: string | null): string {
  const normalizedPlan = typeof planMd === 'string' ? planMd.trim() : '';
  const referencesBlock = renderGoalReferencesBlock(goal.references ?? []);
  // plan.md may already embed the block (authoring appends it); never duplicate.
  const referencesTail =
    referencesBlock && !(normalizedPlan && normalizedPlan.includes(GOAL_REFERENCE_BLOCK_HEADING))
      ? ['', referencesBlock]
      : [];
  if (!normalizedPlan) {
    return [buildGoalStaticContractBlock(goal), ...referencesTail].join('\n');
  }
  return [
    '## 长程任务方案（plan.md · 静态前缀）',
    '',
    truncateGoalRunnerPlan(normalizedPlan),
    ...referencesTail,
  ].join('\n');
}

/** Current phase = running > waiting_gate > first pending (by seq). */
export function findCurrentGoalPhase(goal: GoalDetail): GoalPhase | null {
  const phases = [...goal.phases].sort((a, b) => a.seq - b.seq);
  return (
    phases.find((phase) => phase.status === 'running') ??
    phases.find((phase) => phase.status === 'waiting_gate') ??
    phases.find((phase) => phase.status === 'pending') ??
    null
  );
}

function describeCurrentPhase(goal: GoalDetail): string {
  const phase = findCurrentGoalPhase(goal);
  if (!phase) return '无（无阶段或阶段已全部结束）';
  const total = goal.phases.length;
  const index = [...goal.phases].sort((a, b) => a.seq - b.seq).findIndex((p) => p.id === phase.id) + 1;
  return `${phase.title}（第 ${index}/${total} 阶段 · ${phase.status}）`;
}

/**
 * Ultra-short dynamic state header for the *leading edge of each wakeup
 * message*. Never place this inside the System Prompt.
 */
export function buildGoalDynamicStateHeader(
  goal: GoalDetail,
  opts: { contextUsagePct?: number; softWatermark?: boolean } = {},
): string {
  const countTodos = (status: string) => goal.todos.filter((todo) => todo.status === status).length;
  const passed = goal.criteria.filter((criterion) => criterion.status === 'passed').length;
  const notPassed = goal.criteria.length - passed;
  const requiredNotPassed = goal.criteria.filter(
    (criterion) => criterion.required && criterion.status !== 'passed',
  ).length;

  const pct = opts.contextUsagePct;
  const watermark =
    opts.softWatermark ?? (pct !== undefined && pct >= GOAL_CONTEXT_SOFT_WATERMARK_PCT);

  const lines = [
    '## Goal 动态状态（每轮刷新 · 非契约原文）',
    `- 当前 Phase：${describeCurrentPhase(goal)}`,
    `- Todo：进行中 ${countTodos('in_progress')} · 待办 ${countTodos('pending')} · 阻塞 ${countTodos('blocked')}`,
    `- Criteria：已通过 ${passed} · 未通过 ${notPassed}（其中必填未通过 ${requiredNotPassed}）`,
  ];

  if (watermark) {
    const pctText = pct !== undefined ? `约 ${pct}%（≥${GOAL_CONTEXT_SOFT_WATERMARK_PCT}% 软水位）` : '已接近软水位';
    lines.push(
      `- 水位提醒：上下文已用${pctText}——优先由会话原生 /compact 压缩续跑（绝不提前强杀会话）；若逼近 92% 硬兜底水位再按交接模板产出 ≤${HANDOVER_TACTICAL_NOTES_MAX_CHARS} 字战术交接准备轮转。`,
    );
  }

  return lines.join('\n');
}

/** Hard-truncate the tactical notes so the handover never blows the budget. */
export function truncateHandoverNotes(notes: string, maxChars = HANDOVER_TACTICAL_NOTES_MAX_CHARS): string {
  const normalized = notes.replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * First-turn rehydration prompt after a context rotation. The full plan
 * and Goal contract already live in the System Prompt static prefix, so this
 * prompt only restores dynamic execution state from SQLite plus the previous
 * runner's short tactical notes.
 */
export function buildGoalHandoverRehydrationPrompt(
  goal: GoalDetail,
  snapshot: GoalHandoverSnapshot,
): string {
  const phases = [...goal.phases].sort((a, b) => a.seq - b.seq);
  const phaseLines =
    phases.length === 0
      ? '- （无阶段记录）'
      : phases
          .map((phase, index) => {
            const summary = phase.summary?.trim() ? ` — ${phase.summary.trim()}` : '';
            const gate = phase.gateType === 'manual' ? ' · manual gate' : '';
            return `${index + 1}. ${phase.title} · ${phase.status}${gate}${summary}`;
          })
          .join('\n');

  const openTodos = goal.todos
    .filter((todo) => todo.status === 'pending' || todo.status === 'in_progress' || todo.status === 'blocked')
    .sort((a, b) => a.seq - b.seq);
  const todoLines =
    openTodos.length === 0
      ? '- （无未完成 Todo）'
      : openTodos
          .map((todo) => {
            const detail = todo.detail?.trim() ? ` — ${todo.detail.trim()}` : '';
            const result = todo.resultSummary?.trim() ? `（已有结果摘要：${todo.resultSummary.trim()}）` : '';
            return `- [${todo.status}] #${todo.seq} ${todo.title}${detail}${result}`;
          })
          .join('\n');

  const openCriteria = goal.criteria
    .filter((criterion) => criterion.status !== 'passed')
    .sort((a, b) => a.seq - b.seq);
  const criteriaLines =
    openCriteria.length === 0
      ? '- （所有 Criteria 已通过）'
      : openCriteria
          .map((criterion) => {
            const flags = [criterion.required ? '必填' : '选填', criterion.kind, criterion.status].join('/');
            const excerpt = criterion.lastOutputExcerpt?.trim()
              ? ` — 最近输出：${criterion.lastOutputExcerpt.trim()}`
              : '';
            return `- [${flags}] ${criterion.title}${excerpt}`;
          })
          .join('\n');

  const tacticalNotes = truncateHandoverNotes(snapshot.tacticalSummary ?? '');
  const referencesBlock = renderGoalReferencesBlock(goal.references ?? []);

  return [
    `## 上下文轮转后的首轮重建（快照生成于 ${snapshot.generatedAt}）`,
    '完整的方案与 Goal 契约已保留在当前系统提示词的静态前缀中，此处不再重复；以下仅重建本地 SQLite 中的动态执行态，请结合系统提示中的方案继续推进，不要凭记忆推测。',
    '',
    '### 1. 当前推进状态',
    `- Goal ID：${goal.id}`,
    `- 当前状态：${goal.status}`,
    `- 当前 Phase：${describeCurrentPhase(goal)}`,
    '',
    '### 2. 各 Phase 状态',
    phaseLines,
    '',
    '### 3. 未完成 Todo',
    todoLines,
    '',
    '### 4. 未通过 Criteria',
    criteriaLines,
    '',
    `### 5. 上一轮战术交接（≤${HANDOVER_TACTICAL_NOTES_MAX_CHARS} 字 · 系统提示方案之外的现场信息）`,
    tacticalNotes || '（无战术交接内容）',
    ...(referencesBlock ? ['', referencesBlock] : []),
  ].join('\n');
}
