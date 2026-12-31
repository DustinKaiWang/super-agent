/**
 * 独立纯模块：多 Node × Harness × Model 实时打分路由。
 *
 * - 三维负载均衡惩罚（节点 / 引擎 / 模型），防止任务扎堆与上游限流；
 * - 硬件健康度（磁盘 / 内存 / CPU）自动降权为 `high_load`；
 * - 失败 5 分钟冷却熔断（内存滑动窗口，默认 15 分钟）；
 * - 档位（fast / balanced / strong）与 OS 亲和加权。
 *
 * 不依赖 db / orchestrator 等任何现有模块，输入均为纯数据。
 */

import {
  computeOperatorPoolWeightScoreDelta,
  normalizeOperatorPoolWeight,
  type PermissionLevel,
} from '@super-agent/protocol';

export type ModelTier = 'fast' | 'balanced' | 'strong';
export type RouteStatus = 'healthy' | 'high_load' | 'cooldown';

export interface RouteCandidateNode {
  id: string;
  enabled: boolean;
  /** 仅 `'online'` 的节点参与路由 */
  status: string;
  os?: string | null;
  diskFreeGb?: number | null;
  ramFreeGb?: number | null;
  cpuPct?: number | null;
  /** 该节点可用的引擎 adapterId 列表 */
  availableHarnesses: readonly string[];
  /** 是否为本机受管 WSL 容器节点 */
  isLocalWsl?: boolean;
  /** WSL 容器已挂载的项目 ID 列表 */
  mountedProjectIds?: readonly string[];
}

export interface RouteCandidateModel {
  id: string;
  enabled?: boolean;
  tier?: ModelTier | null;
  note?: string | null;
  credentialId?: string | null;
  /** 派发池实时配额权重（0–100，默认 50） */
  weight?: number | null;
}

export interface RouteCandidateHarness {
  id: string;
  adapterId: string;
  enabled?: boolean;
  /** 非空时该引擎只能绑定到该节点 */
  boundNodeId?: string | null;
  models?: readonly RouteCandidateModel[];
}

export interface ActiveLoadSnapshot {
  /** nodeId -> 活跃任务数 */
  activeOnNode?: Readonly<Record<string, number>>;
  /** harnessId -> 活跃任务数 */
  activeOnHarness?: Readonly<Record<string, number>>;
  /** modelId -> 活跃任务数 */
  activeOnModel?: Readonly<Record<string, number>>;
}

export interface RouteRequest {
  tier?: ModelTier | null;
  preferOs?: string | null;
  requireNodeId?: string | null;
  requireHarnessId?: string | null;
  requireModelId?: string | null;
  /** 要排除的 routeKey 列表（见 makeRouteKey） */
  excludeRoutes?: readonly string[] | null;
  /** 派单权限档位；用于规避 Windows + Codex read-only 沙箱不兼容 */
  permissionLevel?: PermissionLevel;
  /** 当前项目 ID；用于过滤未挂载该项目的本机 WSL 容器节点 */
  projectId?: string | null;
}

export interface ScoredRoute {
  routeKey: string;
  nodeId: string;
  harnessId: string;
  adapterId: string;
  modelId: string;
  score: number;
  weight: number;
  status: RouteStatus;
  tier: ModelTier;
  reasons: string[];
  load: { activeOnNode: number; activeOnHarness: number; activeOnModel: number };
  hardware: { diskFreeGb: number | null; ramFreeGb: number | null; cpuPct: number | null };
  health: RouteHealthSummary | null;
}

// ---------------------------------------------------------------------------
// route key 与档位推断
// ---------------------------------------------------------------------------

export function makeRouteKey(nodeId: string, harnessId: string, modelId: string): string {
  return `${nodeId}::${harnessId}::${modelId}`;
}

const FAST_KEYWORDS = ['flash', 'mini', 'haiku', 'lite'];
const STRONG_KEYWORDS = ['opus', 'pro', 'max', 'reasoner', 'o3', 'sonnet-4', 'gpt-5'];

const TIER_ORDER: Record<ModelTier, number> = { fast: 0, balanced: 1, strong: 2 };

/** 按词元边界匹配关键词，避免 `ge*mini*` 误命中 `mini` 之类的子串陷阱 */
function keywordMatches(text: string, keywords: readonly string[]): boolean {
  return keywords.some((k) => {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text);
  });
}

export function inferModelTier(
  modelId: string,
  explicitTier?: ModelTier | null,
  note?: string | null,
): ModelTier {
  if (explicitTier) return explicitTier;
  const name = String(modelId ?? '').toLowerCase();
  if (keywordMatches(name, FAST_KEYWORDS)) return 'fast';
  if (keywordMatches(name, STRONG_KEYWORDS)) return 'strong';
  if (note) {
    const hint = String(note).toLowerCase();
    if (keywordMatches(hint, FAST_KEYWORDS)) return 'fast';
    if (keywordMatches(hint, STRONG_KEYWORDS)) return 'strong';
  }
  return 'balanced';
}

// ---------------------------------------------------------------------------
// 健康跟踪（内存滑动窗口 + 失败冷却）
// ---------------------------------------------------------------------------

const DEFAULT_WINDOW_MS = 15 * 60_000;
const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const LAST_ERROR_MAX_LEN = 120;

export interface RouteEvent {
  type: 'success' | 'failure';
  atMs: number;
  latencyMs?: number;
  errorSummary?: string;
}

export interface RouteHealthSummary {
  routeKey: string;
  nodeId: string;
  harnessId: string;
  modelId: string;
  recentSuccesses: number;
  recentFailures: number;
  consecutiveFailures: number;
  lastLatencyMs: number | null;
  avgLatencyMs: number | null;
  lastError: string | null;
  cooldownUntilMs: number | null;
  coolingDown: boolean;
  status: RouteStatus;
}

export interface RouteHealthTrackerOptions {
  /** 滑动窗口长度，默认 15 分钟 */
  windowMs?: number;
  /** 失败冷却时长，默认 5 分钟 */
  cooldownMs?: number;
}

interface RouteState {
  events: RouteEvent[];
  consecutiveFailures: number;
  lastError: string | null;
  /** `lastError` 的写入时刻，用于滑窗外自动过期 */
  lastErrorAtMs: number | null;
  cooldownUntilMs: number | null;
}

function truncateError(text: string): string {
  const s = String(text ?? '');
  if (s.length <= LAST_ERROR_MAX_LEN) return s;
  return `${s.slice(0, LAST_ERROR_MAX_LEN - 1)}…`;
}

export class RouteHealthTracker {
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly routes = new Map<string, RouteState>();

  constructor(options: RouteHealthTrackerOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  private stateFor(routeKey: string): RouteState {
    let state = this.routes.get(routeKey);
    if (!state) {
      state = { events: [], consecutiveFailures: 0, lastError: null, lastErrorAtMs: null, cooldownUntilMs: null };
      this.routes.set(routeKey, state);
    }
    return state;
  }

  recordSuccess(
    nodeId: string,
    harnessId: string,
    modelId: string,
    latencyMs?: number,
    nowMs?: number,
  ): void {
    const at = nowMs ?? Date.now();
    const state = this.stateFor(makeRouteKey(nodeId, harnessId, modelId));
    state.events.push({ type: 'success', atMs: at, latencyMs: latencyMs ?? undefined });
    state.consecutiveFailures = 0;
    state.cooldownUntilMs = null;
    // 路由已成功恢复：不再挂历史报错
    state.lastError = null;
    state.lastErrorAtMs = null;
  }

  recordFailure(
    nodeId: string,
    harnessId: string,
    modelId: string,
    errorSummary: string,
    nowMs?: number,
  ): void {
    const at = nowMs ?? Date.now();
    const state = this.stateFor(makeRouteKey(nodeId, harnessId, modelId));
    state.events.push({ type: 'failure', atMs: at, errorSummary: truncateError(errorSummary) });
    state.consecutiveFailures += 1;
    state.lastError = truncateError(errorSummary);
    state.lastErrorAtMs = at;
    state.cooldownUntilMs = at + this.cooldownMs;
  }

  /**
   * 节点重新上线/重连时清掉该节点所有路由的历史残留
   * （`lastError` / 冷却 / 连败，以及窗口内的 failure 事件）。
   */
  clearNodeErrors(nodeId: string): void {
    const prefix = `${nodeId}::`;
    for (const [routeKey, state] of this.routes) {
      if (!routeKey.startsWith(prefix)) continue;
      state.lastError = null;
      state.lastErrorAtMs = null;
      state.consecutiveFailures = 0;
      state.cooldownUntilMs = null;
      state.events = state.events.filter((e) => e.type !== 'failure');
    }
  }

  getHealth(nodeId: string, harnessId: string, modelId: string, nowMs?: number): RouteHealthSummary {
    const at = nowMs ?? Date.now();
    const routeKey = makeRouteKey(nodeId, harnessId, modelId);
    const state = this.routes.get(routeKey);
    if (!state) {
      return {
        routeKey,
        nodeId,
        harnessId,
        modelId,
        recentSuccesses: 0,
        recentFailures: 0,
        consecutiveFailures: 0,
        lastLatencyMs: null,
        avgLatencyMs: null,
        lastError: null,
        cooldownUntilMs: null,
        coolingDown: false,
        status: 'healthy',
      };
    }

    // 淘汰窗口外事件
    const cutoff = at - this.windowMs;
    state.events = state.events.filter((e) => e.atMs >= cutoff);
    // 滑窗外的陈旧错误同步过期，避免污染路由视图
    if (state.lastErrorAtMs !== null && state.lastErrorAtMs < cutoff) {
      state.lastError = null;
      state.lastErrorAtMs = null;
    }

    const recent = state.events;
    const successes = recent.filter((e) => e.type === 'success');
    const failures = recent.filter((e) => e.type === 'failure');
    const latencies = successes
      .map((e) => e.latencyMs)
      .filter((v): v is number => typeof v === 'number');
    // 冷却到期后同步清空时间戳，避免残留旧值
    if (state.cooldownUntilMs !== null && at >= state.cooldownUntilMs) {
      state.cooldownUntilMs = null;
    }
    const coolingDown = state.cooldownUntilMs !== null;

    return {
      routeKey,
      nodeId,
      harnessId,
      modelId,
      recentSuccesses: successes.length,
      recentFailures: failures.length,
      consecutiveFailures: state.consecutiveFailures,
      lastLatencyMs: latencies.length > 0 ? latencies[latencies.length - 1] : null,
      avgLatencyMs:
        latencies.length > 0
          ? latencies.reduce((sum, v) => sum + v, 0) / latencies.length
          : null,
      lastError: state.lastError,
      cooldownUntilMs: state.cooldownUntilMs,
      coolingDown,
      status: coolingDown ? 'cooldown' : 'healthy',
    };
  }
}

// ---------------------------------------------------------------------------
// 打分
// ---------------------------------------------------------------------------

function isWindowsNodeOs(os: string | null | undefined): boolean {
  const normalized = String(os ?? '').toLowerCase();
  return normalized === 'win32' || normalized.includes('windows') || normalized.includes('win32');
}

function isIncompatibleWindowsCodexReadOnly(
  adapterId: string,
  os: string | null | undefined,
  permissionLevel: PermissionLevel | null | undefined,
): boolean {
  return permissionLevel === 'read-only' && adapterId === 'codex' && isWindowsNodeOs(os);
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countOf(map: Readonly<Record<string, number>> | undefined, key: string): number {
  const v = map?.[key];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function scoreRoutes(
  nodes: readonly RouteCandidateNode[],
  harnesses: readonly RouteCandidateHarness[],
  activeLoad: ActiveLoadSnapshot,
  healthTracker?: RouteHealthTracker | null,
  request?: RouteRequest | null,
): ScoredRoute[] {
  const req = request ?? {};
  const exclude = new Set(req.excludeRoutes ?? []);
  const activeOnNode = activeLoad?.activeOnNode ?? {};
  const activeOnHarness = activeLoad?.activeOnHarness ?? {};
  const activeOnModel = activeLoad?.activeOnModel ?? {};
  const nowMs = Date.now();

  const results: ScoredRoute[] = [];

  for (const node of nodes ?? []) {
    if (!node || !node.enabled || node.status !== 'online') continue;
    if (req.requireNodeId && node.id !== req.requireNodeId) continue;
    if (
      node.isLocalWsl === true &&
      (!req.projectId ||
        !(Array.isArray(node.mountedProjectIds) && node.mountedProjectIds.includes(req.projectId)))
    ) {
      continue;
    }

    for (const harness of harnesses ?? []) {
      if (!harness || harness.enabled === false) continue;
      if (req.requireHarnessId && harness.id !== req.requireHarnessId) continue;
      if (!node.availableHarnesses.includes(harness.adapterId)) continue;
      const boundNodeId = harness.boundNodeId ?? null;
      if (boundNodeId && boundNodeId !== node.id) continue;

      for (const model of harness.models ?? []) {
        if (!model || model.enabled === false) continue;
        if (req.requireModelId && model.id !== req.requireModelId) continue;

        const routeKey = makeRouteKey(node.id, harness.id, model.id);
        if (exclude.has(routeKey)) continue;

        results.push(
          scoreSingleRoute({
            node,
            harness,
            model,
            routeKey,
            nowMs,
            activeOnNode: countOf(activeOnNode, node.id),
            activeOnHarness: countOf(activeOnHarness, harness.id),
            activeOnModel: countOf(activeOnModel, model.id),
            healthTracker: healthTracker ?? null,
            requestTier: req.tier ?? null,
            preferOs: req.preferOs ?? null,
            permissionLevel: req.permissionLevel ?? null,
          }),
        );
      }
    }
  }

  results.sort(compareScoredRoutes);
  return results;
}

function compareScoredRoutes(a: ScoredRoute, b: ScoredRoute): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.load.activeOnModel !== b.load.activeOnModel) return a.load.activeOnModel - b.load.activeOnModel;
  if (a.load.activeOnNode !== b.load.activeOnNode) return a.load.activeOnNode - b.load.activeOnNode;
  if (a.nodeId !== b.nodeId) return a.nodeId < b.nodeId ? -1 : 1;
  if (a.harnessId !== b.harnessId) return a.harnessId < b.harnessId ? -1 : 1;
  if (a.modelId !== b.modelId) return a.modelId < b.modelId ? -1 : 1;
  return 0;
}

function scoreSingleRoute(input: {
  node: RouteCandidateNode;
  harness: RouteCandidateHarness;
  model: RouteCandidateModel;
  routeKey: string;
  nowMs: number;
  activeOnNode: number;
  activeOnHarness: number;
  activeOnModel: number;
  healthTracker: RouteHealthTracker | null;
  requestTier: ModelTier | null;
  preferOs: string | null;
  permissionLevel: PermissionLevel | null;
}): ScoredRoute {
  const { node, harness, model, routeKey, nowMs } = input;
  let score = 100;
  const reasons: string[] = [];
  let status: RouteStatus = 'healthy';

  // ---- 硬件健康度 ----
  const diskFreeGb = numOrNull(node.diskFreeGb);
  const ramFreeGb = numOrNull(node.ramFreeGb);
  const cpuPct = numOrNull(node.cpuPct);
  let hardwarePenalized = false;

  if (diskFreeGb !== null && diskFreeGb < 5) {
    score -= 45;
    status = 'high_load';
    hardwarePenalized = true;
    reasons.push(`磁盘剩余 ${diskFreeGb}GB < 5GB (-45)`);
  }
  if (ramFreeGb !== null && ramFreeGb < 2) {
    score -= 40;
    status = 'high_load';
    hardwarePenalized = true;
    reasons.push(`内存剩余 ${ramFreeGb}GB < 2GB (-40)`);
  }
  if (cpuPct !== null && cpuPct > 85) {
    score -= 30;
    status = 'high_load';
    hardwarePenalized = true;
    reasons.push(`CPU ${cpuPct}% > 85% (-30)`);
  }
  if (!hardwarePenalized) {
    let bonus = 0;
    if (ramFreeGb !== null) bonus += Math.min(10, Math.max(0, ramFreeGb) * 0.3);
    if (cpuPct !== null) bonus += Math.max(0, 100 - cpuPct) * 0.1;
    if (bonus > 0) {
      score += bonus;
      reasons.push(`硬件余量 +${bonus.toFixed(1)}`);
    }
  }

  // ---- 三维分散惩罚 ----
  const load = {
    activeOnNode: input.activeOnNode,
    activeOnHarness: input.activeOnHarness,
    activeOnModel: input.activeOnModel,
  };
  if (load.activeOnNode > 0) {
    score -= load.activeOnNode * 12;
    reasons.push(`节点并发 ${load.activeOnNode} (-${load.activeOnNode * 12})`);
  }
  if (load.activeOnHarness > 0) {
    score -= load.activeOnHarness * 10;
    reasons.push(`引擎并发 ${load.activeOnHarness} (-${load.activeOnHarness * 10})`);
  }
  if (load.activeOnModel > 0) {
    score -= load.activeOnModel * 15;
    reasons.push(`模型并发 ${load.activeOnModel} (-${load.activeOnModel * 15})`);
  }

  // ---- 失败冷却与历史故障 ----
  const health = input.healthTracker
    ? input.healthTracker.getHealth(node.id, harness.id, model.id, nowMs)
    : null;
  if (health?.coolingDown) {
    score -= 80;
    status = 'cooldown';
    reasons.push(`冷却中: ${health.lastError ?? '未知错误'} (-80)`);
  } else if (health && health.recentFailures > 0) {
    score -= health.recentFailures * 8;
    reasons.push(`窗口内失败 ${health.recentFailures} 次 (-${health.recentFailures * 8})`);
  }

  // ---- 档位亲和 ----
  const tier = inferModelTier(model.id, model.tier ?? null, model.note ?? null);
  if (input.requestTier) {
    const diff = Math.abs(TIER_ORDER[tier] - TIER_ORDER[input.requestTier]);
    if (diff === 0) {
      score += 15;
      reasons.push(`档位匹配 ${input.requestTier} (+15)`);
    } else if (diff === 2) {
      score -= 10;
      reasons.push(`档位跨两档 ${tier} ↔ ${input.requestTier} (-10)`);
    }
  }

  // ---- Windows + Codex read-only 沙箱不兼容 ----
  if (
    input.permissionLevel === 'read-only' &&
    harness.adapterId === 'codex' &&
    isWindowsNodeOs(node.os)
  ) {
    score -= 200;
    reasons.push('Windows 宿主不支持 Codex read-only 沙箱 (-200)');
  }

  // ---- 派发池配额权重 ----
  const weight = normalizeOperatorPoolWeight(model.weight);
  const weightDelta = computeOperatorPoolWeightScoreDelta(weight);
  if (weightDelta !== 0) {
    score += weightDelta;
    const sign = weightDelta > 0 ? '+' : '';
    reasons.push(`配额权重 ${sign}${weightDelta} (${weight})`);
  }

  // ---- OS 亲和 ----
  if (input.preferOs) {
    const nodeOs = String(node.os ?? '').toLowerCase();
    const want = String(input.preferOs).toLowerCase();
    if (nodeOs.includes(want)) {
      score += 20;
      reasons.push(`OS 亲和 ${node.os} (+20)`);
    } else {
      score -= 20;
      reasons.push(`OS 不匹配 期望 ${input.preferOs} 实际 ${node.os || '未知'} (-20)`);
    }
  }

  return {
    routeKey,
    nodeId: node.id,
    harnessId: harness.id,
    adapterId: harness.adapterId,
    modelId: model.id,
    score,
    weight,
    status,
    tier,
    reasons,
    load,
    hardware: { diskFreeGb, ramFreeGb, cpuPct },
    health,
  };
}

// ---------------------------------------------------------------------------
// 选路
// ---------------------------------------------------------------------------

export function pickBestRoute(
  nodes: readonly RouteCandidateNode[],
  harnesses: readonly RouteCandidateHarness[],
  activeLoad: ActiveLoadSnapshot,
  healthTracker?: RouteHealthTracker | null,
  request?: RouteRequest | null,
): { best: ScoredRoute | null; alternatives: ScoredRoute[] } {
  const scored = scoreRoutes(nodes, harnesses, activeLoad, healthTracker, request);
  const best = scored.length > 0 ? scored[0] : null;
  const nodeOsById = new Map((nodes ?? []).map((node) => [node.id, node.os]));
  const alternatives: ScoredRoute[] = [];
  for (const route of scored.slice(1)) {
    if (route.status === 'cooldown') continue;
    if (
      isIncompatibleWindowsCodexReadOnly(
        route.adapterId,
        nodeOsById.get(route.nodeId),
        request?.permissionLevel,
      )
    ) {
      continue;
    }
    alternatives.push(route);
    if (alternatives.length >= 3) break;
  }
  return { best, alternatives };
}
