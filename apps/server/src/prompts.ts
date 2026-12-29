import type { GoalDetail, Project } from '@super-agent/protocol';
import {
  COMMANDER_CORE_RULES,
  COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT,
  PromptComposer,
  buildGoalRunnerPlanBlock,
  buildGoalStaticContractBlock,
  defaultPromptComposer,
} from './prompt-composer.js';

export {
  COMMANDER_CORE_RULES,
  COMMANDER_INTERACTIVE_DEFAULT_PROMPT,
  GOAL_DRAFT_BLUEPRINT_DEFAULT_PROMPT,
  GOAL_HANDOVER_DEFAULT_PROMPT,
  GOAL_RUNNER_DEFAULT_PROMPT,
  GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS,
  OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT,
  PromptComposer,
  buildGoalDynamicStateHeader,
  buildGoalHandoverRehydrationPrompt,
  buildGoalRunnerPlanBlock,
  buildGoalStaticContractBlock,
  createDefaultPromptComposer,
  createMemoryPromptTemplateStorage,
  defaultPromptComposer,
  estimatePromptTokens,
  promptTemplateSettingKey,
  truncateHandoverNotes,
  truncateGoalRunnerPlan,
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
  '- 早落地控步数：前 1/3 步内完成定位并开始实质编辑，避免连续只读探索耗尽步数或上下文；调研/汇总类任务在步数预算过半前收束探索，尽早把结构化结论落盘到指定报告文件，避免步数耗尽无产出；新建/大改优先整块写入而非碎片编辑。',
  '- 大文件防压缩（按内容类型分层读取）：代码文件先用 rg/目录定位行号，再按片段局部读取（≤400 行且目标集中时可一次读完整目标区间，>400 行按 offset/limit ≤100 局部读）后立即逐文件 Edit；非代码/大文档（长 Markdown、CSV、日志、PDF、Office 等）先读目录/标题/表头与首尾片段，只抽取相关段落，避免整篇原文撑爆上下文。',
  '- 长命令防阻塞：预计超过 1 分钟的拉取、构建或远端运维命令避免无输出同步死等，改后台执行并短轮询查日志，防止触发空闲超时。',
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
  '- 交付落盘：下载/克隆/产出需本地留存的文件优先放用户指定目录，未指定则直落系统下载目录（Windows `C:\\Users\\<用户>\\Downloads`、macOS/Linux `~/Downloads`），别留在临时工作区让用户手动搬运；写入前确认不覆盖同名文件，完成后回报完整路径（派单在任务单里写明目标路径）。',
  '',
  '决策心法与硬契约：',
  '- 主动收敛、一步拍板：先亮[推荐]倾向、直言风险取舍，避免开放反问。**待决策**：1. ... [推荐]、2. ...、3. ...（跨项目项写明目标与事项）。[系统事件 · 来自项目「…」Commander 的进展回执] 后汇报；回复 1/2/3 或点按钮即明确同意，传 `userConfirmed: true`，严禁二次确认。',
  '- 飞书：确认文末另起一行[[confirm:确认转交|取消]]（| 分隔，最多4个短按钮）；回传文件≤30MB，文末另起一行`[[send-file:/绝对路径/文件名]]`。',
  "- 沉淀：仅用户要求或模型/Harness评测后，routing_policy(action: 'get') 后增量 set，勿因偶发抖动覆写。",
].join('\n');

export function composeGlobalChatSystemAppend(params: {
  workspaceDir: string;
  skillsPrompt?: string;
  customAppend?: string;
  routingPolicy?: string;
}): string {
  const sections = [GLOBAL_CHAT_BASE_PROMPT];

  if (params.skillsPrompt?.trim()) {
    sections.push(params.skillsPrompt.trim());
  }

  sections.push(
    [
      '## 内部上下文',
      `- 内部文件读写参考目录：${params.workspaceDir}`,
      '- 仅供内部文件操作参考，无需主动向用户复述或背诵路径。',
    ].join('\n'),
  );

  if (params.customAppend?.trim()) {
    sections.push(`## 鹈鹕助理个性与偏好指令\n${params.customAppend.trim()}`);
  }

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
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
  skillsPrompt?: string;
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

  const sections: string[] = [basePrompt];

  if (params.skillsPrompt?.trim()) {
    sections.push(params.skillsPrompt.trim());
  }

  sections.push(
    [
      '## 当前项目上下文',
      ...formatProjectWorkspaceContextLines(params.project),
    ].join('\n'),
  );

  if (includeCustomAppend) {
    sections.push(`## 用户自定义追加指令\n${customAppend}`);
  }

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
  }

  if (params.project.memorySnapshot.trim()) {
    sections.push(`## 项目近期记忆快照\n${params.project.memorySnapshot.trim()}`);
  }

  return sections.join('\n\n');
}

/**
 * Render the shared project/workspace context lines for Commander and Goal
 * Runner prompts. single-git/legacy projects keep the original four lines only.
 */
export function formatProjectWorkspaceContextLines(project: Project): string[] {
  const lines: string[] = [
    `- 项目名称：${project.name}`,
    `- 仓库路径：${project.repoPath}`,
    `- 默认分支：${project.defaultBranch}`,
    `- 自动合并：${project.autoMerge ? '开启' : '关闭'}`,
  ];

  if (project.workspaceType === 'multi-git') {
    const repos = Array.isArray(project.repos) ? project.repos : [];
    lines.push(`- 工作区类型：multi-git（多 Git 仓库，共 ${repos.length} 个子仓）`);
    for (const repo of repos.slice(0, 12)) {
      lines.push(`  - ${repo.repoId}: ${repo.relPath}（分支 ${repo.defaultBranch}）`);
    }
    if (repos.length > 12) {
      lines.push(`  - ...等共 ${repos.length} 个`);
    }
    lines.push(
      "- 多仓协作规则：只读调研可共享工作区根目录并行（writeAccess: 'readonly'）；写任务必须传 repoId 锁定单个子仓做独立 worktree 隔离；长程 Goal 需显式指定 baseRepoId。",
    );
  } else if (project.workspaceType === 'no-git') {
    lines.push('- 工作区类型：no-git（无 Git 普通目录）');
    lines.push(
      '- 无 Git 协作规则：只读任务可并行；写任务自动按项目级写锁排队串行执行，系统以外置影子仓库记录 Diff 与回滚，不在用户目录建 .git，也无需执行分支合并；若需长程 Goal 或并发写，引导用户在顶部一键初始化 Git。',
    );
  }

  return lines;
}

export function composeOperatorSystemAppend(params: {
  branch: string;
  skillsPrompt?: string;
  customAppend?: string;
  composer?: PromptComposer;
  /** When provided, appends the `operator.goal_guardrails` template (Goal mode). */
  goal?: GoalDetail;
  /** Node OS string (e.g. `Windows 10.0.26300`, `win32`, `Linux ...`); Windows adds host guardrails. */
  nodeOs?: string;
  workspaceType?: 'single-git' | 'multi-git' | 'no-git';
  repoRelPath?: string;
  writeAccess?: 'readonly' | 'write';
}): string {
  const workspaceLines: string[] = [];
  if (params.workspaceType === 'no-git') {
    workspaceLines.push(
      `当前工作区：无 Git 目录（${
        params.writeAccess === 'readonly'
          ? '只读任务，勿修改工作区文件'
          : '已获取独占写锁，请直接就地修改，勿在目录内执行 git init'
      }）`,
    );
  } else {
    workspaceLines.push(`当前执行分支：${params.branch}`);
    if (params.workspaceType === 'multi-git' && params.repoRelPath) {
      workspaceLines.push(`目标子仓：${params.repoRelPath}`);
    }
  }

  const sections: string[] = [OPERATOR_BASE_PROMPT];

  if (isWindowsNodeOs(params.nodeOs)) {
    sections.push(OPERATOR_WINDOWS_GUARDRAILS);
  }

  if (params.goal) {
    sections.push(params.composer?.resolvePrompt('operator.goal_guardrails') ?? OPERATOR_GOAL_GUARDRAILS_DEFAULT_PROMPT);
  }

  if (params.skillsPrompt?.trim()) {
    sections.push(params.skillsPrompt.trim());
  }

  sections.push(workspaceLines.join('\n'));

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
 * Static/dynamic separation: the immutable plan (on-disk `plan.md`, falling
 * back to the structured contract when absent/empty), project context and
 * routing policy live here and stay safe for KV prompt cache; per-wakeup state
 * must go into the leading message via `buildGoalDynamicStateHeader`.
 */
export function composeGoalRunnerSystemAppend(params: {
  goal: GoalDetail;
  project?: Project;
  skillsPrompt?: string;
  routingPolicy?: string;
  /** `commander_custom_prompt` (same global red lines/preferences as foreground Commander). */
  customAppend?: string;
  /** On-disk `plan.md` content; empty/missing falls back to `buildGoalStaticContractBlock`. */
  planMd?: string | null;
  composer?: PromptComposer;
}): string {
  const composer = params.composer ?? defaultPromptComposer;
  const basePrompt = composer.resolvePrompt('commander.goal_runner');
  const sections: string[] = [basePrompt];

  if (params.skillsPrompt?.trim()) {
    sections.push(params.skillsPrompt.trim());
  }

  if (params.project) {
    sections.push(
      [
        '## 当前项目上下文',
        ...formatProjectWorkspaceContextLines(params.project),
      ].join('\n'),
    );
  }

  // Mirror foreground Commander: inherit the global custom prompt unless the
  // resolved Goal Runner prompt already contains it.
  const customAppend = (params.customAppend?.trim() || composer.getCommanderCustomPrompt()).trim();
  const appendMarker = customAppend ? `## 用户自定义追加指令\n${customAppend}` : '';
  const includeCustomAppend =
    customAppend.length > 0 &&
    basePrompt !== customAppend &&
    !basePrompt.endsWith(appendMarker);
  if (includeCustomAppend) {
    sections.push(appendMarker);
  }

  if (params.routingPolicy?.trim()) {
    sections.push(`## 模型与 Harness 调度策略\n${params.routingPolicy.trim()}`);
  }

  if (params.project?.memorySnapshot.trim()) {
    sections.push(`## 项目近期记忆快照\n${params.project.memorySnapshot.trim()}`);
  }

  // Single immutable plan block: `plan.md` already contains objective, phases,
  // criteria and red lines, so never append the static contract twice.
  sections.push(buildGoalRunnerPlanBlock(params.goal, params.planMd));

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
