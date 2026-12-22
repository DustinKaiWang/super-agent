/**
 * Commander 引擎切换器的纯逻辑层。
 *
 * Wave 2-B 起，Commander 模型池是**精确 `(harnessId, modelId)` 条目清单**
 * （协议侧 `CommanderPoolEntry`）。切换器直接逐条消费这份清单：
 * - 同一个 harness 下多个不同 model 各自独立成行；
 * - `models: []` 的纯 CLI 引擎（如 antigravity）**不再因为模型表为空被丢弃**；
 * - 项目 / 鹈鹕当前正在用的模型即使不在池内也会被前置保留（`isOutsidePool`）。
 *
 * 不含 React / DOM 依赖，便于在 `node --test` 下直接覆盖。
 * 入参只声明本模块真正用到的最小字段集合，协议侧 `HarnessConfig` 可结构化赋值，
 * 避免把 UI 逻辑与协议 Zod 类型细节耦合在一起。
 */
import type { CommanderPoolEntry, HarnessConfig } from '@super-agent/protocol';

export interface CommanderPoolModelLike {
  id: string;
  name?: string;
  enabled?: boolean;
}

export interface CommanderPoolHarnessLike {
  id: string;
  name?: string;
  adapterId?: string;
  nodeId?: string;
  /** 'sdk' | 'cli'（放宽为 string，避免与协议实现强耦合）。 */
  mode?: string;
  enabled?: boolean;
  /** 协议侧为 'available' | 'unavailable'，这里放宽为 unknown，避免与协议实现强耦合。 */
  availability?: unknown;
  unavailableReason?: unknown;
  models?: readonly CommanderPoolModelLike[];
}

/** 解析入口可接受协议 `HarnessConfig` 或测试/兼容用的宽松结构。 */
export type CommanderPoolHarnessSource = CommanderPoolHarnessLike | HarnessConfig;

/** 池内可用的模型（`enabled !== false` 视为启用，缺省即启用）。 */
function enabledModels<T extends CommanderPoolModelLike>(harness: { models?: readonly T[] } | null | undefined): T[] {
  if (!harness || !harness.models) return [];
  const out: T[] = [];
  for (const model of harness.models) {
    if (model && model.id && model.enabled !== false) out.push(model);
  }
  return out;
}

function trimStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/* ============================================================
   LEGACY helpers — 仍被其他调用点 / 旧测试使用，保持兼容
   ============================================================ */

/**
 * 判断某个引擎是否属于 Commander 引擎池（**harness 维度**的旧语义）。
 *
 * 精确条目池请改用 `resolveCommanderPoolEntries()`；本函数保留给仍在按引擎
 * 维度筛选的调用点：`null`（未配置池）代表"全量回退"，空数组同样按全量回退处理。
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
 * 按 harness 维度列出可被选中的引擎：池内成员、已启用、运行时可满足（非 unavailable）、
 * 且至少有一个可用模型。顺序沿用入参顺序（即设置页的展示顺序），保持稳定。
 *
 * 注意：纯 CLI 引擎（`models: []`）在这里仍会被过滤掉 —— 精确池请走
 * `resolveCommanderPoolEntries()`。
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

/* ============================================================
   Wave 2-B: 精确 (harnessId, modelId) 池清单解析
   ============================================================ */

/** 一条已解析的 Commander 可选条目（精确 harness + 模型）。 */
export interface ResolvedCommanderPoolItem {
  /** `${harnessId}::${modelId}`，可作为列表 key。 */
  key: string;
  harnessId: string;
  modelId: string;
  /** 优先取 harness.models 中对应 name，找不到回退 modelId。 */
  modelName: string;
  /** harness?.name || harnessId。 */
  harnessName: string;
  /** harness?.adapterId || ''。 */
  adapterId: string;
  /** 'sdk' | 'cli' | ''（引擎缺失或 mode 非法时为 ''）。 */
  mode: 'sdk' | 'cli' | '';
  /** harness?.nodeId || ''。 */
  nodeId: string;
  /** 引擎缺失 / 停用 / 运行时不可满足时为 false。 */
  available: boolean;
  unavailableReason?: string;
  /** 是否等于全局默认 (defaultHarnessId, defaultModelId)。 */
  isDefault: boolean;
  /** 是否等于当前绑定 (currentHarnessId, currentModelId)。 */
  isCurrent: boolean;
  /** 是否是为了兜住当前绑定而被前置塞入的非池内条目。 */
  isOutsidePool: boolean;
}

export interface ResolveCommanderPoolInput {
  /** 精确 `(harnessId, modelId)` 池清单；缺省 / 空数组走兼容回退。 */
  pool?: readonly CommanderPoolEntry[] | null;
  /** 全部引擎配置（协议 `HarnessConfig` 或宽松结构）。 */
  harnesses: readonly CommanderPoolHarnessSource[] | null | undefined;
  /** 当前会话 / 项目绑定的引擎 id。 */
  currentHarnessId?: string | null;
  /** 当前会话 / 项目绑定的模型 id。 */
  currentModelId?: string | null;
  /** 全局默认引擎 id（用于 `isDefault` 徽章）。 */
  defaultHarnessId?: string | null;
  /** 全局默认模型 id（用于 `isDefault` 徽章）。 */
  defaultModelId?: string | null;
}

/** `(harnessId, modelId)` → 稳定 key。 */
export function commanderPoolEntryKey(harnessId: string, modelId: string): string {
  return `${harnessId}::${modelId}`;
}

function indexHarnesses(
  harnesses: readonly CommanderPoolHarnessSource[] | null | undefined,
): Map<string, CommanderPoolHarnessLike> {
  const map = new Map<string, CommanderPoolHarnessLike>();
  if (!Array.isArray(harnesses)) return map;
  for (const raw of harnesses) {
    const harness: CommanderPoolHarnessLike | undefined = raw;
    const id = trimStr(harness?.id);
    if (!id || map.has(id)) continue;
    map.set(id, harness as CommanderPoolHarnessLike);
  }
  return map;
}

function availabilityOf(harness: CommanderPoolHarnessLike | undefined): boolean {
  if (!harness) return false;
  // 停用或运行时不可满足（节点离线 / 凭证缺失）都视为不可用。
  if (harness.enabled === false) return false;
  // 缺省视为可用，与 `getCommanderPoolHarnesses` 的既有语义保持一致。
  return String(harness.availability ?? 'available') !== 'unavailable';
}

function modeOf(harness: CommanderPoolHarnessLike | undefined): 'sdk' | 'cli' | '' {
  const mode = trimStr(harness?.mode);
  if (mode === 'sdk' || mode === 'cli') return mode;
  return '';
}

function modelNameOf(harness: CommanderPoolHarnessLike | undefined, modelId: string): string {
  const hit = (harness?.models ?? []).find((model) => model && model.id === modelId);
  return trimStr(hit?.name) || modelId;
}

/**
 * 解析切换器要渲染的条目清单。
 *
 * 规则：
 * 1. `pool` 非空 → 严格按池顺序逐条映射（去重），**绝不因为 `harness.models` 为空而丢弃条目**
 *    （antigravity 等纯 CLI 引擎的模型名直接回退成 `modelId`）；
 * 2. `pool` 为空 / 未传 → 兼容回退：`[全局默认, 当前绑定]` 去重；仍为空时再按引擎的可用模型展开，
 *    确保列表永不空；
 * 3. 当前绑定 `(currentHarnessId, currentModelId)` 不在清单内 → 前置插入一条
 *    `isCurrent: true, isOutsidePool: true` 的条目，保证正在用的模型永不丢失。
 */
export function resolveCommanderPoolEntries(input: ResolveCommanderPoolInput): ResolvedCommanderPoolItem[] {
  const { pool, harnesses, currentHarnessId, currentModelId, defaultHarnessId, defaultModelId } = input;
  const byId = indexHarnesses(harnesses);

  const curHarnessId = trimStr(currentHarnessId);
  const curModelId = trimStr(currentModelId);
  const defHarnessId = trimStr(defaultHarnessId);
  const defModelId = trimStr(defaultModelId);

  const entries: CommanderPoolEntry[] = [];
  const seen = new Set<string>();
  const push = (harnessId: unknown, modelId: unknown) => {
    const hid = trimStr(harnessId);
    const mid = trimStr(modelId);
    if (!hid || !mid) return;
    const key = commanderPoolEntryKey(hid, mid);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ harnessId: hid, modelId: mid });
  };

  const poolList = Array.isArray(pool) ? pool.filter(Boolean) : [];
  if (poolList.length > 0) {
    for (const entry of poolList) push(entry.harnessId, entry.modelId);
  } else {
    // 兼容回退：优先「全局默认 + 当前绑定」，随后按引擎可用模型兜底。
    push(defHarnessId, defModelId);
    push(curHarnessId, curModelId);
    if (entries.length === 0) {
      for (const harness of byId.values()) {
        if (!availabilityOf(harness)) continue;
        for (const model of enabledModels(harness)) push(harness.id, model.id);
      }
    }
  }

  const matchesCurrent = (harnessId: string, modelId: string): boolean => {
    if (!curHarnessId && !curModelId) return false;
    if (curHarnessId && harnessId !== curHarnessId) return false;
    if (curModelId && modelId !== curModelId) return false;
    return true;
  };

  const matchesDefault = (harnessId: string, modelId: string): boolean => {
    if (!defModelId) return false;
    if (modelId !== defModelId) return false;
    return defHarnessId ? harnessId === defHarnessId : true;
  };

  const build = (entry: CommanderPoolEntry, isOutsidePool: boolean): ResolvedCommanderPoolItem => {
    const harness = byId.get(entry.harnessId);
    const available = availabilityOf(harness);
    const reasonRaw = trimStr(harness?.unavailableReason);
    const item: ResolvedCommanderPoolItem = {
      key: commanderPoolEntryKey(entry.harnessId, entry.modelId),
      harnessId: entry.harnessId,
      modelId: entry.modelId,
      modelName: modelNameOf(harness, entry.modelId),
      harnessName: trimStr(harness?.name) || entry.harnessId,
      adapterId: trimStr(harness?.adapterId),
      mode: modeOf(harness),
      nodeId: trimStr(harness?.nodeId),
      available,
      isDefault: matchesDefault(entry.harnessId, entry.modelId),
      isCurrent: matchesCurrent(entry.harnessId, entry.modelId),
      isOutsidePool,
    };
    if (!available && reasonRaw) item.unavailableReason = reasonRaw;
    return item;
  };

  const items = entries.map((entry) => build(entry, false));

  // 当前绑定的模型不在池内时前置保留，避免项目 / 鹈鹕当前模型从列表里消失。
  const curKey = curHarnessId && curModelId ? commanderPoolEntryKey(curHarnessId, curModelId) : '';
  if (curKey && !seen.has(curKey)) {
    items.unshift(build({ harnessId: curHarnessId, modelId: curModelId }, true));
  }

  return items;
}

/**
 * 过渡期兼容：把旧版按 harness 维度配置的池成员（`poolHarnessIds`）展开成精确条目清单。
 *
 * 仅在调用方尚未传入精确 `pool` 时使用；展开规则与旧语义一致（启用 + 运行时可满足 + 有可用模型），
 * 池为空 / 未配置时返回空数组，由 `resolveCommanderPoolEntries` 的兼容回退接管。
 */
export function deriveCommanderPoolFromHarnessIds(
  harnesses: readonly CommanderPoolHarnessSource[] | null | undefined,
  poolHarnessIds: readonly string[] | null | undefined,
): CommanderPoolEntry[] {
  if (!Array.isArray(harnesses) || !Array.isArray(poolHarnessIds) || poolHarnessIds.length === 0) return [];
  const byId = indexHarnesses(harnesses);
  const out: CommanderPoolEntry[] = [];
  const seen = new Set<string>();
  for (const rawId of poolHarnessIds) {
    const harnessId = trimStr(rawId);
    if (!harnessId) continue;
    const harness = byId.get(harnessId);
    if (!harness || !availabilityOf(harness)) continue;
    for (const model of enabledModels(harness)) {
      const key = commanderPoolEntryKey(harnessId, model.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ harnessId, modelId: model.id });
    }
  }
  return out;
}
