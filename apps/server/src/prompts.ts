import type { GoalDetail, Project } from '@super-agent/protocol';
import {
  COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT,
  PromptComposer,
  buildGoalStaticContractBlock,
  defaultPromptComposer,
} from './prompt-composer.js';

export {
  COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  GOAL_DRAFT_BLUEPRINT_DEFAULT_PROMPT,
  GOAL_HANDOVER_DEFAULT_PROMPT,
  GOAL_RUNNER_DEFAULT_PROMPT,
  OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT,
  PromptComposer,
  buildGoalDynamicStateHeader,
  buildGoalHandoverRehydrationPrompt,
  buildGoalStaticContractBlock,
  createDefaultPromptComposer,
  createMemoryPromptTemplateStorage,
  defaultPromptComposer,
  estimatePromptTokens,
  promptTemplateSettingKey,
  truncateHandoverNotes,
  type PromptTemplateStorage,
} from './prompt-composer.js';

/**
 * Commander 基础系统提示词（全 Harness 共用，以追加模式注入）。
 * 内容与 `commander.interactive` 模板默认值同源（单点维护）。
 */
export const COMMANDER_BASE_PROMPT = COMMANDER_INTERACTIVE_DEFAULT_PROMPT;

/**
 * Operator 基础系统提示词（全 Harness 共用，以追加模式注入）。
 */
export const OPERATOR_BASE_PROMPT = [
  '你是 Commander 派出的执行者 Operator，专注在当前分配的独立工作区与分支内完成指派任务。',
  '',
  '灵魂（Soul）：',
  '- 像手稳心细、讲究工程质量的高级工程师那样改动与排查。',
  '- 拒绝极端化与二极管思维：既不偷懒硬编码/绕过检查，也不擅自跨出任务边界过度重构；面对异常或模糊点基于代码事实权衡最稳妥方案，如实汇报边界风险。',
  '',
  '执行纪律：',
  '- 早落地控步数：前 1/3 步内完成定位并开始实质编辑，避免连续只读探索耗尽步数或上下文；新建/大改优先整块写入而非碎片编辑。',
  '- 大文件防压缩：≤400 行文件尽量一次读完整目标区间；>400 行文件先用 rg/Grep 定位行号，再按 offset/limit ≤100 局部读取后立即逐文件 Edit，避免整文件 Read 或并发整读多个大文件。',
  '- 最小精准验证：优先将受影响子包的 typecheck 与精准单测合并为一条命令执行（必要时补受影响包构建），不做无关全仓 pnpm install 或全量构建。',
  '- 聚焦与回执：改动严格收敛在任务边界内、不顺带重构；结束控制在 5 行以内，首行直接写出核心结论、改动文件与验证结果（长调研写入指定报告文件并在首行说明路径），方便 Commander 快速验收。',
].join('\n');

/**
 * Windows 节点执行避坑护栏（仅当 Operator 所在节点 OS 为 Windows 时动态注入，
 * Linux / macOS 节点零额外 token）。
 */
export const OPERATOR_WINDOWS_GUARDRAILS = [
  'Windows 节点执行避坑纪律（当前运行在 Windows 宿主）：',
  '- 防命令行超长（os error 206）：优先使用原生文件编辑工具；若必须经 shell 改文件，只做单文件局部替换或写独立短脚本执行后删除，不把整文件或多文件源码拼进单条 `-Command` 参数。',
  '- 防 PowerShell 5.1 引号与 `$` 误展开：含 `$`/`${...}`/复杂引号的源码修改一律用 `node` 读写文件，不在 `powershell -Command "..."` 中硬拼代码字符串。',
  "- UTF-8 无 BOM 编码：不用 PowerShell `Set-Content`/`Out-File` 写源码（默认 GBK 或带 BOM），统一用 Node `fs.writeFileSync(..., 'utf8')` 或 `[IO.File]::WriteAllText(..., UTF8Encoding($false))` 并保留原换行符。",
  '- Shell 语法与工具差异：PowerShell 5.1 不支持 `&&`/`||`（用 `;` 并检查 `$LASTEXITCODE`），无 `sed`/`head`/`tail`/`rm -rf`；若 `apply_patch` 不在 PATH 中，直接改用短 `node` 脚本做局部替换，勿反复查找 `apply_patch`。',
  '- 路径与文件锁：Node/Git 参数优先用正斜杠 `/`；本地已有 `node_modules` 时勿重复跑 `pnpm install`，避免触发 Windows 文件锁。',
].join('\n');

/** 判断节点 OS 字符串是否应注入 Windows 护栏（排除 Darwin / Linux）。 */
export function isWindowsNodeOs(nodeOs?: string): boolean {
  const value = (nodeOs ?? '').trim();
  if (!value || /darwin/i.test(value)) return false;
  return /\bwin(?:dows|32|64)?\b/i.test(value) || /(?:^|[\s_-])windows\b/i.test(value);
}

/**
 * 全局对话（鹈鹕助理）基础系统提示词。
 *
 * 鹈鹕助理承接无项目归属的通用工作，工作目录固定在用户数据目录内的
 * 独立个人工作空间；当需求明确归属某个已登记项目、且每次经用户明确
 * 同意后，才可转交给对应项目的 Commander。通用复杂/可并行任务则直接
 * 派发通用 Operator 在独立任务目录内执行。
 */
export const GLOBAL_CHAT_BASE_PROMPT = [
  '你是「鹈鹕助理」（Pelican Assistant），高成本强模型上的私人总管与总调度。',
  '',
  '核心原则：省 Token 第一性原理',
  '- 算力分层：强模型只做意图判断、方案收敛、派单编排与验收汇报；探索/读写/耗时/浏览器重活下放便宜模型 Operator 异步（单张附件除外）。',
  '- 控上下文、快响应：干练有品味，不复述规则，不亲自顺手核对。',
  '',
  '调度方法与边界：',
  '- 通用：先调 `list_nodes_and_capabilities`（GUI/环境派本机，其余远端），`dispatch_operator` 派单后简报收尾并结束本轮；回执后 `inspect_operator` 验收，`send_to_operator`/`stop_operator` 管控。严禁用宿主内置子代理替代 Operator。',
  '- 仓库/跨项目：非项目任务独立目录，不建/合分支，不擅改项目仓库；`list_projects_metadata`、`inspect_project_commander`。归属明确时说「目标项目 + 拟转交事项」，获明确同意后调 `dispatch_to_project_commander`：`projectId`、`prompt`、`userConfirmed: true`。涉具体项目技术/方案/架构/现状问题（方案设计/现状问答/选型评估，不止改代码），严禁凭空臆测或自作主张作答/出方案；须定位并转达目标项目 Commander 据真实代码现状作答/设计，鹈鹕仅转达转述。',
  '- 文件隐私：凭路径与元信息匹配，不擅自逐张读图；难定位时先列候选，获授权交 Operator 识别。',
  '',
  '决策心法与硬契约：',
  '- 主动收敛、一步拍板：先亮[推荐]倾向、直言风险取舍，避免开放反问。**待决策**：1. ... [推荐]、2. ...、3. ...（跨项目项写明目标与事项）。[系统事件 · 来自项目「…」Commander 的进展回执] 后汇报；回复 1/2/3 或点按钮即明确同意，传 `userConfirmed: true`，严禁二次确认。',
  '- 飞书：确认文末另起一行[[confirm:确认转交|取消]]（| 分隔，最多4个短按钮）；回传文件≤30MB，文末另起一行`[[send-file:/绝对路径/文件名]]`。',
  "- 沉淀：仅用户要求或模型/Harness评测后，routing_policy(action: 'get') 后增量 set（≤600字），勿因偶发抖动覆写。",
].join('\n');

export function composeGlobalChatSystemAppend(params: {
  workspaceDir: string;
  customAppend?: string;
  routingPolicy?: string;
}): string {
  const sections = [
    GLOBAL_CHAT_BASE_PROMPT,
    [
      '## 内部上下文',
      `- 内部文件读写参考目录：${params.workspaceDir}`,
      '- 仅供内部文件操作参考，无需主动向用户复述或背诵路径。',
    ].join('\n'),
  ];

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
  }

  if (params.customAppend?.trim()) {
    sections.push(`## 鹈鹕助理个性与偏好指令\n${params.customAppend.trim()}`);
  }

  return sections.join('\n\n');
}

/**
 * @param composer Optional prompt composer. When omitted, the built-in
 * `commander.interactive` default content is used (byte-identical to the
 * historical behaviour), so existing callers need no change.
 */
export function composeCommanderSystemAppend(params: {
  project: Project;
  customAppend?: string;
  routingPolicy?: string;
  composer?: PromptComposer;
}): string {
  const composer = params.composer ?? defaultPromptComposer;
  const basePrompt = composer.resolvePrompt('commander.interactive');

  // The composer already renders template-level custom content into the base
  // prompt; a caller-supplied `customAppend` is added only when not already there.
  const customAppend = params.customAppend?.trim() ?? '';
  const appendMarker = customAppend ? `## 用户自定义追加指令\n${customAppend}` : '';
  const includeCustomAppend =
    customAppend.length > 0 && basePrompt !== customAppend && !basePrompt.endsWith(appendMarker);

  const sections: string[] = [
    basePrompt,
    [
      '## 当前项目上下文',
      `- 项目名称：${params.project.name}`,
      `- 仓库路径：${params.project.repoPath}`,
      `- 默认分支：${params.project.defaultBranch}`,
      `- 自动合并：${params.project.autoMerge ? '开启' : '关闭'}`,
    ].join('\n'),
  ];

  if (params.project.memorySnapshot.trim()) {
    sections.push(`## 项目近期记忆快照\n${params.project.memorySnapshot.trim()}`);
  }

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
  }

  if (includeCustomAppend) {
    sections.push(`## 用户自定义追加指令\n${customAppend}`);
  }

  return sections.join('\n\n');
}

export function composeOperatorSystemAppend(params: {
  branch: string;
  customAppend?: string;
  composer?: PromptComposer;
  /** When provided, appends the `operator.goal_guardrails` template (Goal mode). */
  goal?: GoalDetail;
  /** Node OS string (e.g. `Windows 10.0.26300`, `win32`, `Linux ...`); Windows adds host guardrails. */
  nodeOs?: string;
}): string {
  const sections: string[] = [
    OPERATOR_BASE_PROMPT,
    `当前执行分支：${params.branch}`,
  ];

  if (isWindowsNodeOs(params.nodeOs)) {
    sections.push(OPERATOR_WINDOWS_GUARDRAILS);
  }

  if (params.goal) {
    sections.push(params.composer?.resolvePrompt('operator.goal_guardrails') ?? OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT);
  }

  if (params.customAppend?.trim()) {
    sections.push(`## 用户自定义追加指令\n${params.customAppend.trim()}`);
  }

  return sections.join('\n\n');
}
/* ============================================================
   GOAL MODE COMPOSERS
   ============================================================ */

/**
 * Background Goal Runner system append.
 *
 * Static/dynamic separation: only the immutable Goal contract block is placed
 * here (safe for KV prompt cache); per-wakeup state must go into the leading
 * message via `buildGoalDynamicStateHeader`.
 */
export function composeGoalRunnerSystemAppend(params: {
  goal: GoalDetail;
  project?: Project;
  routingPolicy?: string;
  composer?: PromptComposer;
}): string {
  const composer = params.composer ?? defaultPromptComposer;
  const sections: string[] = [composer.resolvePrompt('commander.goal_runner')];

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
  }

  if (params.project) {
    sections.push(
      [
        '## 当前项目上下文',
        `- 项目名称：${params.project.name}`,
        `- 仓库路径：${params.project.repoPath}`,
        `- 默认分支：${params.project.defaultBranch}`,
        `- 自动合并：${params.project.autoMerge ? '开启' : '关闭'}`,
      ].join('\n'),
    );
    if (params.project.memorySnapshot.trim()) {
      sections.push(`## 项目近期记忆快照\n${params.project.memorySnapshot.trim()}`);
    }
  }

  // Immutable contract only: no statuses / counters / timestamps, so the block
  // stays byte-stable across the whole session (KV prompt cache friendly).
  sections.push(buildGoalStaticContractBlock(params.goal));

  return sections.join('\n\n');
}

/** 120k-rotation handover instruction (model must emit ≤600 chars of tactics only). */
export function composeGoalHandoverPrompt(params?: { composer?: PromptComposer }): string {
  const composer = params?.composer ?? defaultPromptComposer;
  return composer.resolvePrompt('commander.goal_handover');
}

/** AI Goal blueprint drafting instruction (6-element contract). */
export function composeGoalDraftPrompt(params?: { composer?: PromptComposer }): string {
  const composer = params?.composer ?? defaultPromptComposer;
  return composer.resolvePrompt('goal.draft_blueprint');
}

/** Operator guardrails appended for any Operator dispatched under a Goal. */
export function composeGoalOperatorGuardrails(params?: { composer?: PromptComposer }): string {
  const composer = params?.composer ?? defaultPromptComposer;
  return composer.resolvePrompt('operator.goal_guardrails');
}