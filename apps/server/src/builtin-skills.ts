import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillRecord } from '@super-agent/protocol';
import type { SuperAgentDb } from './db.js';

/**
 * Bundled platform skills live under `apps/server/bundled-skills/` and are
 * scanned read-only with `origin: 'builtin'`. Legacy versions seeded a copy of
 * the benchmark skill into the user's platform `skillsDir`; this module owns
 * safe cleanup of those redundant copies while preserving user edits.
 */

/** Stable id of the built-in harness/model benchmark SOP skill. */
export const BUILTIN_SKILL_BENCHMARK_ID = 'harness-model-benchmark';

/** 403 message returned by public skill mutation routes for bundled builtins. */
export const BUILTIN_SKILL_IMMUTABLE_ERROR =
  '平台内置技能随版本自动更新，不支持修改、停用或删除';

/** 403 rejection when mutating (PATCH/DELETE) a bundled builtin skill. */
export function builtinSkillMutationRejection(
  skill: Pick<SkillRecord, 'origin'> | null | undefined,
): { status: 403; error: string } | null {
  return skill?.origin === 'builtin'
    ? { status: 403, error: BUILTIN_SKILL_IMMUTABLE_ERROR }
    : null;
}

/** 409 rejection when creating/importing a skill whose id collides with a builtin. */
export function builtinSkillImportRejection(
  existing: Pick<SkillRecord, 'origin'> | null | undefined,
  id: string,
): { status: 409; error: string } | null {
  return existing?.origin === 'builtin'
    ? {
        status: 409,
        error: `技能 ID「${id}」已被平台内置技能占用（内置技能优先于平台技能），不能创建或导入同名技能`,
      }
    : null;
}

/** Setting key recording the set of builtin skill ids seeded by legacy versions. */
export const BUILTIN_SKILLS_SEED_KEY = 'builtin_skills_seeded_v1';

/** Subset of the platform DB accepted by legacy compatibility helpers. */
export type BuiltinSkillsDb = Pick<
  SuperAgentDb,
  'getSetting' | 'setSetting' | 'updateSkillPref'
>;

/** Frozen snapshot of the markdown legacy versions seeded; never update this. */
export const LEGACY_BENCHMARK_SKILL_MARKDOWN = [
  '---',
  'name: "harness-model-benchmark"',
  'description: "当用户要求评测或对比多个模型、Harness 引擎的效果与 Token 消耗时按此 SOP 执行，并在验收后用 routing_policy 工具沉淀结论"',
  '---',
  '',
  '# 模型与 Harness 对照评测 SOP',
  '',
  '适用场景：需要横向对比多个「模型」或多个「Harness 引擎」的实际效果与 Token 消耗。',
  '执行前先明确被测对象、对照维度与验收口径，然后严格按本 SOP 推进，中途不得随意变更口径。',
  '',
  '## 1. 评测准备',
  '',
  '- 为每个被测对象创建独立 worktree/分支，分支名带评测编号，便于产物隔离与回溯。',
  '- 记录环境基线：节点（机器/容器）、基线 commit、模型版本、Harness 版本，全部写进报告首页。',
  '- 评测期间禁止混入无关改动；非评测产物的临时文件用完即删。',
  '',
  '## 2. 控制变量原则',
  '',
  '- 同节点、同基线 commit 上运行全部对照分支，禁止跨环境混合采样。',
  '- 逐字节相同的 Prompt：任务描述、注入上下文、工具定义完全一致，不允许任何措辞差异。',
  '- 测 Harness 时锁定同一模型；测模型时锁定同一 Harness 与同版本运行时。',
  '- 每组对照至少覆盖 T1/T2 两类题型，多轮样本按失败率单独统计，不做混合平均。',
  '',
  '## 3. 双题型设计',
  '',
  '### T1：宽范围只读定位',
  '',
  '- 任务：跨文件追踪数据流或定位根因，结论写入限定行数的临时调研报告。',
  '- 用 `git add -N` 登记报告文件，全程零源码改动，验收后即清理。',
  '- 检验点：探索速度、工具调用稳定性、上下文效率（有无重复读取与无效分支）。',
  '',
  '### T2：目标明确真实改动 + 验证',
  '',
  '- 任务：最小改动修复或实现 + 补充单测，并跑通构建、类型检查与单测全绿。',
  '- 检验点：编辑精准度、代码严密性（类型安全、边界处理）、验证闭环是否完整。',
  '- 只合入 T2 的产物；T1 仅记录过程指标，不进入合入决策。',
  '',
  '## 4. Token 口径归一化与成本当量',
  '',
  '不同 Harness 的 usage 口径不一致，统计前必须先归一化，否则对比无效：',
  '',
  '- Claude Code（Anthropic 口径）：`inputTokens` **不含** `cacheReadTokens`；',
  '  Total Input = inputTokens + cacheReadTokens；Uncached = inputTokens。',
  '- Codex / DeepSeek（OpenAI 口径）：`inputTokens` **含** `cacheReadTokens`；',
  '  Uncached = inputTokens - cacheReadTokens；Total Input = inputTokens。',
  '- 相对成本当量：`CostEq = Uncached + 0.1 × CacheRead + 3 × Output`。',
  '- CostEq 必须结合耗时与失败率综合评估，不单独作为排名依据。',
  '',
  '## 5. 收尾与沉淀',
  '',
  '- 仅合入 T2 质量最优的分支，其余评测分支一律不合入，并清理临时工作区与评测分支。',
  '- 输出统一格式的对照结论表：被测对象、题型、通过率、耗时、失败率与 CostEq。',
  '- 经用户确认后，先调 `routing_policy(action: "get")` 读取现有策略，再增量合并本轮结论。',
  '- 用 `routing_policy(action: "set")` 写入精炼后的调度策略，总长建议 ≤600 字。',
  '- 沉淀内容需包含：适用模型/任务类型、成败关键因子、口径备注，避免与既有策略冲突。',
  '',
].join('\n');

/**
 * Resolve the bundled skills directory: explicit override > env > repo default.
 * The env value only wins when the directory actually exists on this host, so a
 * stale/foreign `SUPER_AGENT_BUNDLED_SKILLS_DIR` falls back to the shipped dir.
 */
export function resolveBundledSkillsDir(override?: string): string {
  const explicit = override?.trim();
  if (explicit) return path.resolve(explicit);
  const fromEnv = process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (fs.existsSync(resolved)) return resolved;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '../bundled-skills');
}

function normalizeLegacyMarkdown(markdown: string): string {
  return markdown.replace(/\r/g, '').trim();
}

function removeDuplicateSkillDir(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(dir);
    } else {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the legacy seeded copy of the benchmark skill from the user's
 * platform `skillsDir` when it is byte-for-byte (modulo CRLF/outer whitespace)
 * identical to the old builtin markdown. User-modified copies are preserved.
 */
export function cleanupLegacySeededBuiltinSkills(
  skillsDir: string,
  db?: BuiltinSkillsDb,
): { removed: string[]; preserved: string[] } {
  void db;
  const removed: string[] = [];
  const preserved: string[] = [];
  const legacyDir = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID);
  const skillFile = path.join(legacyDir, 'SKILL.md');

  let raw: string;
  try {
    if (!fs.statSync(skillFile).isFile()) return { removed, preserved };
    raw = fs.readFileSync(skillFile, 'utf8');
  } catch {
    return { removed, preserved };
  }

  if (normalizeLegacyMarkdown(raw) !== normalizeLegacyMarkdown(LEGACY_BENCHMARK_SKILL_MARKDOWN)) {
    preserved.push(BUILTIN_SKILL_BENCHMARK_ID);
    return { removed, preserved };
  }

  if (removeDuplicateSkillDir(legacyDir)) {
    removed.push(BUILTIN_SKILL_BENCHMARK_ID);
  } else {
    preserved.push(BUILTIN_SKILL_BENCHMARK_ID);
  }
  return { removed, preserved };
}

/**
 * Compatibility shim for callers that still invoke the old seeder. Builtin
 * skills now come from `bundled-skills/`, so this only cleans up legacy seeded
 * copies and never writes into the user's `skillsDir`.
 */
export function ensureBuiltinSkills(
  skillsDir: string,
  db?: BuiltinSkillsDb,
): { seeded: string[] } {
  cleanupLegacySeededBuiltinSkills(skillsDir, db);
  return { seeded: [] };
}
