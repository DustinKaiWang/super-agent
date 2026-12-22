/**
 * Commander 引擎切换器的纯逻辑层：引擎池成员判定、可切换引擎列表、默认模型解析。
 *
 * 不含 React / DOM 依赖，便于在 `node --test` 下直接覆盖。
 * 入参只声明本模块真正用到的最小字段集合，`HarnessConfig` 可结构化赋值，
 * 避免把 UI 逻辑与协议 Zod 类型细节耦合在一起。
 */

export interface CommanderPoolModelLike {
  id: string;
  name?: string;
  enabled?: boolean;
}

export interface CommanderPoolHarnessLike {
  id: string;
  name?: string;
  nodeId?: string;
  enabled?: boolean;
  /** 协议侧为 'available' | 'unavailable'，这里放宽为 unknown，避免与协议实现强耦合。 */
  availability?: unknown;
  unavailableReason?: unknown;
  models?: readonly CommanderPoolModelLike[];
}

/** 池内可用的模型（`enabled !== false` 视为启用，缺省即启用）。 */
function enabledModels<T extends CommanderPoolModelLike>(harness: { models?: readonly T[] } | null | undefined): T[] {
  if (!harness || !harness.models) return [];
  const out: T[] = [];
  for (const model of harness.models) {
    if (model && model.id && model.enabled !== false) out.push(model);
  }
  return out;
}

/**
 * 判断某个引擎是否属于 Commander 引擎池。
 *
 * 与后端 `getCommanderPoolHarnessIds()` 的语义保持一致：
 * `null`（未配置池）代表"全量回退"，即所有引擎都在池内；空数组同样按全量回退处理，
 * 以免出现"池已配置但为空"导致切换器无任何可选项。
 */
export function isHarnessInCommanderPool(
  harness: { id: string } | null | undefined,
  poolHarnessIds: readonly string[] | null | undefined,
): boolean {
  if (!harness || !harness.id) return false;
  if (!poolHarnessIds || poolHarnessIds.length === 0) return true;
  return poolHarnessIds.includes(harness.id);
}

/**
 * 列出切换器里真正可以被选中的引擎：
 * 池内成员、已启用、运行时可满足（非 unavailable）、且至少有一个可用模型。
 * 顺序沿用入参顺序（即设置页的展示顺序），保持稳定。
 */
export function getCommanderPoolHarnesses<T extends CommanderPoolHarnessLike>(
  harnesses: readonly T[] | null | undefined,
  poolHarnessIds: readonly string[] | null | undefined,
): T[] {
  if (!Array.isArray(harnesses)) return [];
  return harnesses.filter((harness) => {
    if (!harness || !harness.id) return false;
    // 停用的引擎不可能被指挥官调用，直接排除。
    if (harness.enabled === false) return false;
    // 节点离线 / 凭证缺失等运行时不满足的情况不进入候选。
    if (String(harness.availability ?? '') === 'unavailable') return false;
    if (!isHarnessInCommanderPool(harness, poolHarnessIds)) return false;
    // 没有任何可用模型的引擎无法提供对话。
    return enabledModels(harness).length > 0;
  });
}

/**
 * 解析某个引擎的默认模型：
 * 优先使用 `preferredModelId`（必须是该引擎当前可用的模型），否则回落到第一个可用模型。
 * 没有任何可用模型时返回空串，由调用方决定如何提示。
 */
export function getHarnessDefaultModelId(
  harness: CommanderPoolHarnessLike | null | undefined,
  preferredModelId?: string | null,
): string {
  const models = enabledModels(harness);
  if (models.length === 0) return '';

  const preferred = (preferredModelId ?? '').trim();
  if (preferred) {
    const hit = models.find((model) => model.id === preferred);
    if (hit) return hit.id;
  }
  return models[0].id;
}
