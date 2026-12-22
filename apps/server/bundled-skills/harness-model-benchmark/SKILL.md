---
name: "harness-model-benchmark"
description: "当用户要求评测或对比多个模型、Harness 引擎的效果与 Token 消耗时按此 SOP 执行，并在验收后用 routing_policy 工具沉淀结论"
scope: commander
---

# 模型与 Harness 对照评测 SOP

适用场景：需要横向对比多个「模型」或多个「Harness 引擎」的实际效果与 Token 消耗。
执行前先明确被测对象、对照维度与验收口径，然后严格按本 SOP 推进，中途不得随意变更口径。

## 1. 评测准备

- 为每个被测对象创建独立 worktree/分支，分支名带评测编号，便于产物隔离与回溯。
- 记录环境基线：节点（机器/容器）、基线 commit、模型版本、Harness 版本与实测 `reasoningEffort` 档位
  （不支持该参数的引擎标注 `引擎默认/不支持`），全部写进报告首页。
- 评测期间禁止混入无关改动；非评测产物的临时文件用完即删。

## 2. 控制变量原则

- 同节点、同基线 commit 上运行全部对照分支，禁止跨环境混合采样。
- 逐字节相同的 Prompt：任务描述、注入上下文、工具定义完全一致，不允许任何措辞差异。
- 测 Harness 时锁定同一模型；测模型时锁定同一 Harness 与同版本运行时。
- 锁定同一 `reasoningEffort`：基准对比固定同一档位（默认 `medium`），否则引擎默认档位漂移会让效果差异无法归因。
- 每组对照至少覆盖 T1/T2 两类题型，多轮样本按失败率单独统计，不做混合平均。

## 3. 双题型设计

### T1：宽范围只读定位

- 任务：跨文件追踪数据流或定位根因，结论写入限定行数的临时调研报告。
- 用 `git add -N` 登记报告文件，全程零源码改动，验收后即清理。
- 检验点：探索速度、工具调用稳定性、上下文效率（有无重复读取与无效分支）。

### T2：目标明确真实改动 + 验证

- 任务：最小改动修复或实现 + 补充单测，并跑通构建、类型检查与单测全绿。
- 检验点：编辑精准度、代码严密性（类型安全、边界处理）、验证闭环是否完整。
- 只合入 T2 的产物；T1 仅记录过程指标，不进入合入决策。

## 4. Token 口径归一化与成本当量

不同 Harness 的 usage 口径不一致，统计前必须先归一化，否则对比无效：

- Claude Code（Anthropic 口径）：`inputTokens` **不含** `cacheReadTokens`；
  Total Input = inputTokens + cacheReadTokens；Uncached = inputTokens。
- Codex / DeepSeek（OpenAI 口径）：`inputTokens` **含** `cacheReadTokens`；
  Uncached = inputTokens - cacheReadTokens；Total Input = inputTokens。
- 相对成本当量：`CostEq = Uncached + 0.1 × CacheRead + 3 × Output`。
- `reasoningTokens` 单独列出：思考 Token 多按 Output 单价计费，混进 `outputTokens` 会被总量掩盖，需与 `CostEq` 一起评估。
- CostEq 必须结合耗时与失败率综合评估，不单独作为排名依据。

### 省 Token 漏斗剪枝与止损

`模型 × Harness × 思考强度` 的全量笛卡尔积在千行大文件与全仓构建上会滚出数百万 Cache Token，且多数组合没有决策价值，因此改用两阶段漏斗：

- **阶段 1（轻量海选）**：锁定基准 `reasoningEffort`，只用小体积微题（目标改动 1–2 个小文件 ≤100 行、只跑单文件单测）快速淘汰工具报错多或质量差的组合；已有基线结论的旧组合不重复复测，只增测新模型/新版 Harness，并锚定 1 个已测基线作对照。
- **阶段 2（思考强度敏感度）**：只对胜出的 Top 1–2 个主力组合比思考强度，优先只测 `low` vs `high` 两端，检验低档能否保住通过率与质量，据此定日常默认档位。
- **单题止损**：单题设步数与预算红线，明显死循环、连续工具报错或 Token 异常暴涨时立即中止记失败，不在死局里硬烧到步数上限。

## 5. 收尾与沉淀

- 仅合入 T2 质量最优的分支，其余评测分支一律不合入，并清理临时工作区与评测分支。
- 输出统一格式的对照结论表：被测对象、题型、通过率、耗时、失败率、`reasoningTokens`、`CostEq` 与实测 `reasoningEffort`。
- 经用户确认后，先调 `routing_policy(action: "get")` 读取现有策略，再增量合并本轮结论。
- 用 `routing_policy(action: "set")` 写入精炼后的调度策略，总长建议 ≤1000 字；只写可复用的结论，不要把评测过程写成流水账。
- 沉淀内容需包含：适用模型/任务类型、成败关键因子、口径备注，避免与既有策略冲突。
