import fs from 'node:fs';
import path from 'node:path';
import type { SuperAgentDb } from './db.js';

/**
 * Built-in, editable platform skill seeds.
 *
 * On first startup these are materialized into the platform `skillsDir` as
 * ordinary folder-backed skills, so users can freely edit / disable / delete
 * them from the Skill Center. A marker setting records which seeds have been
 * provisioned; once recorded, `ensureBuiltinSkills` never touches the folder
 * again — user edits, disables and deletions survive restarts.
 */

/** Stable id of the built-in harness/model benchmark SOP skill. */
export const BUILTIN_SKILL_BENCHMARK_ID = 'harness-model-benchmark';

/** Setting key recording the set of builtin skill ids already seeded. */
export const BUILTIN_SKILLS_SEED_KEY = 'builtin_skills_seeded_v1';

/** Subset of the platform DB the seeder needs. */
export type BuiltinSkillsDb = Pick<
  SuperAgentDb,
  'getSetting' | 'setSetting' | 'updateSkillPref'
>;

interface BuiltinSkillSeed {
  id: string;
  markdown: string;
}

const BENCHMARK_SKILL_MARKDOWN = [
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

/** The builtin seeds shipped with the platform. */
export const BUILTIN_SKILLS: BuiltinSkillSeed[] = [
  {
    id: BUILTIN_SKILL_BENCHMARK_ID,
    markdown: BENCHMARK_SKILL_MARKDOWN,
  },
];

/**
 * Parse the seeded-marker setting. Accepts a JSON array of ids, a JSON object
 * whose truthy keys are ids, or a plain comma-separated list; malformed input
 * is treated as a comma list and silently tolerated.
 */
function readSeededIds(raw: string): Set<string> {
  const out = new Set<string>();
  const text = raw.trim();
  if (!text) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) out.add(item.trim());
    }
    return out;
  }
  if (parsed && typeof parsed === 'object') {
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.trim() && value) out.add(key.trim());
    }
    return out;
  }
  for (const item of text.split(',')) {
    if (item.trim()) out.add(item.trim());
  }
  return out;
}

/**
 * Idempotently materialize builtin skills into `skillsDir`.
 *
 * For each builtin skill whose id is not yet recorded in the seeded marker:
 * if the target folder does not exist yet, write `SKILL.md` (UTF-8, no BOM)
 * and enable the skill with `scope: 'commander'`; if a user-created folder of
 * the same name already exists, leave its files untouched. Either way the id
 * is recorded in `BUILTIN_SKILLS_SEED_KEY`, so later boots never overwrite or
 * resurrect anything the user edited, disabled or deleted. The returned
 * `seeded` array only contains ids actually materialized in this call.
 */
export function ensureBuiltinSkills(
  skillsDir: string,
  db: BuiltinSkillsDb,
): { seeded: string[] } {
  const seededIds = readSeededIds(db.getSetting(BUILTIN_SKILLS_SEED_KEY));
  const seededNow: string[] = [];
  let markerDirty = false;

  for (const skill of BUILTIN_SKILLS) {
    if (seededIds.has(skill.id)) continue;

    const dir = path.join(skillsDir, skill.id);
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.markdown, 'utf8');
        db.updateSkillPref(skill.id, {
          enabled: true,
          scope: 'commander',
        });
        seededNow.push(skill.id);
      }
      seededIds.add(skill.id);
      markerDirty = true;
    } catch (error) {
      // Failed provisioning is retried on next boot: don't record the marker.
      console.warn(
        `[builtin-skills] seed "${skill.id}" 未完成，将在下次启动重试：`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  if (markerDirty) {
    db.setSetting(BUILTIN_SKILLS_SEED_KEY, JSON.stringify([...seededIds].sort()));
  }

  return { seeded: seededNow };
}
