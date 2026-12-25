import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  makeRouteKey,
  inferModelTier,
  RouteHealthTracker,
  scoreRoutes,
  pickBestRoute,
  type RouteCandidateNode,
  type RouteCandidateHarness,
  type RouteCandidateModel,
} from '../src/router.ts';

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

function makeNode(overrides: Partial<RouteCandidateNode> = {}): RouteCandidateNode {
  return {
    id: 'node-1',
    enabled: true,
    status: 'online',
    os: 'Linux',
    diskFreeGb: 50,
    ramFreeGb: 16,
    cpuPct: 20,
    availableHarnesses: ['claude-code'],
    ...overrides,
  };
}

function makeModel(overrides: Partial<RouteCandidateModel> = {}): RouteCandidateModel {
  return { id: 'glm-4.7', enabled: true, tier: null, note: null, ...overrides };
}

function makeHarness(overrides: Partial<RouteCandidateHarness> = {}): RouteCandidateHarness {
  return {
    id: 'h-1',
    adapterId: 'claude-code',
    enabled: true,
    boundNodeId: null,
    models: [makeModel()],
    ...overrides,
  };
}

/** 健康基准分：100 + min(10, 16*0.3) + (100-20)*0.1 = 112.8 */
const HEALTHY_BASE = 112.8;

function almostEqual(actual: number, expected: number, eps = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) < eps,
    `分数应约为 ${expected}，实际 ${actual}`,
  );
}

// ---------------------------------------------------------------------------
// ① 基础：routeKey 与档位推断
// ---------------------------------------------------------------------------

test('makeRouteKey 拼接 node::harness::model', () => {
  assert.equal(makeRouteKey('n1', 'h1', 'm1'), 'n1::h1::m1');
});

test('inferModelTier 显式档位优先于名称启发式', () => {
  assert.equal(inferModelTier('gpt-4o-mini', 'strong'), 'strong');
  assert.equal(inferModelTier('claude-opus-4', 'fast'), 'fast');
  assert.equal(inferModelTier('glm-4.7', null, null), 'balanced');
});

test('inferModelTier fast 关键词：flash/mini/haiku/lite', () => {
  for (const id of ['gemini-2.5-flash', 'gpt-4o-mini', 'claude-haiku-4.5', 'deepseek-lite']) {
    assert.equal(inferModelTier(id), 'fast', `${id} 应为 fast`);
  }
});

test('inferModelTier strong 关键词：opus/pro/max/reasoner/o3/sonnet-4/gpt-5', () => {
  for (const id of [
    'claude-opus-4.5',
    'gemini-2.5-pro',
    'qwen-max',
    'deepseek-reasoner',
    'o3',
    'claude-sonnet-4-5',
    'gpt-5',
  ]) {
    assert.equal(inferModelTier(id), 'strong', `${id} 应为 strong`);
  }
});

test('inferModelTier 无关键词命中回退 balanced，note 仅在名称未命中时兜底', () => {
  assert.equal(inferModelTier('glm-4.7'), 'balanced');
  assert.equal(inferModelTier('glm-4.7', null, 'haiku 级别的小模型'), 'fast');
  // 名称已命中时不看 note
  assert.equal(inferModelTier('gemini-flash', null, '这是最强模型 max 级'), 'fast');
});

// ---------------------------------------------------------------------------
// ② 过滤规则
// ---------------------------------------------------------------------------

test('过滤：离线与停用节点不参与路由', () => {
  const offline = scoreRoutes(
    [makeNode({ id: 'bad', status: 'offline' }), makeNode({ id: 'good' })],
    [makeHarness()],
    {},
  );
  assert.equal(offline.length, 1);
  assert.equal(offline[0].nodeId, 'good');

  const disabled = scoreRoutes(
    [makeNode({ id: 'bad', enabled: false }), makeNode({ id: 'good' })],
    [makeHarness()],
    {},
  );
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].nodeId, 'good');
});

test('过滤：停用引擎与未在节点 availableHarnesses 中的引擎', () => {
  const disabledHarness = scoreRoutes(
    [makeNode()],
    [makeHarness({ id: 'bad', enabled: false }), makeHarness({ id: 'good' })],
    {},
  );
  assert.equal(disabledHarness.length, 1);
  assert.equal(disabledHarness[0].harnessId, 'good');

  const adapterMismatch = scoreRoutes(
    [makeNode({ availableHarnesses: ['codex'] })],
    [makeHarness({ id: 'claude-h', adapterId: 'claude-code' })],
    {},
  );
  assert.equal(adapterMismatch.length, 0);
});

test('过滤：绑定节点的引擎只落到绑定节点，不匹配则跳过', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'n1' }), makeNode({ id: 'n2' })],
    [makeHarness({ id: 'bound', boundNodeId: 'n2' })],
    {},
  );
  assert.equal(routes.length, 1);
  assert.equal(routes[0].nodeId, 'n2');
  assert.equal(routes[0].harnessId, 'bound');
});

test('过滤：停用模型被跳过', () => {
  const routes = scoreRoutes(
    [makeNode()],
    [
      makeHarness({
        models: [makeModel({ id: 'm-off', enabled: false }), makeModel({ id: 'm-on' })],
      }),
    ],
    {},
  );
  assert.equal(routes.length, 1);
  assert.equal(routes[0].modelId, 'm-on');
});

test('过滤：requireNodeId / requireHarnessId / requireModelId 精确收敛', () => {
  const nodes = [makeNode({ id: 'n1' }), makeNode({ id: 'n2' })];
  const models = [makeModel({ id: 'm1' }), makeModel({ id: 'm2' })];
  const harnesses = [
    makeHarness({ id: 'h1', adapterId: 'claude-code', models }),
    makeHarness({ id: 'h2', adapterId: 'codex', models }),
  ];
  const allNodes = [...nodes, makeNode({ id: 'n3', availableHarnesses: ['codex'] })];

  const byNode = scoreRoutes(allNodes, harnesses, {}, null, { requireNodeId: 'n2' });
  assert.ok(byNode.length > 0);
  assert.ok(byNode.every((r) => r.nodeId === 'n2'));

  const byHarness = scoreRoutes(allNodes, harnesses, {}, null, { requireHarnessId: 'h2' });
  assert.ok(byHarness.length > 0);
  assert.ok(byHarness.every((r) => r.harnessId === 'h2'));

  const byModel = scoreRoutes(allNodes, harnesses, {}, null, { requireModelId: 'm1' });
  assert.ok(byModel.length > 0);
  assert.ok(byModel.every((r) => r.modelId === 'm1'));
});

// ---------------------------------------------------------------------------
// ③ 三维负载打散
// ---------------------------------------------------------------------------

test('负载打散：优先空闲节点（activeOnNode 惩罚）', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'busy' }), makeNode({ id: 'idle' })],
    [makeHarness()],
    { activeOnNode: { busy: 2 } },
  );
  assert.equal(routes[0].nodeId, 'idle');
  almostEqual(routes[0].score, HEALTHY_BASE);
  almostEqual(routes[1].score, HEALTHY_BASE - 24);
  assert.match(routes[1].reasons.join(' '), /节点并发 2/);
});

test('负载打散：优先空闲引擎（activeOnHarness 惩罚）', () => {
  const routes = scoreRoutes(
    [
      makeNode({ id: 'n1', availableHarnesses: ['claude-code', 'codex'] }),
      makeNode({ id: 'n2', availableHarnesses: ['claude-code', 'codex'] }),
    ],
    [
      makeHarness({ id: 'busy-h', adapterId: 'claude-code' }),
      makeHarness({ id: 'free-h', adapterId: 'codex' }),
    ],
    { activeOnHarness: { 'busy-h': 3 } },
  );
  // busy-h 在所有候选节点上都被扣 30，free-h 不扣
  assert.equal(routes[0].harnessId, 'free-h');
  almostEqual(routes[0].score, HEALTHY_BASE);
  // 前两名都是空闲引擎 free-h（两个节点），之后才是被扣 30 的 busy-h
  assert.ok(
    routes.slice(0, 2).every((r) => r.harnessId === 'free-h'),
    '空闲引擎应占据前两名',
  );
  assert.ok(routes.slice(2).every((r) => r.harnessId === 'busy-h'));
  assert.match(routes[2].reasons.join(' '), /引擎并发 3/);
});

test('负载打散：优先空闲模型（activeOnModel 惩罚，权重最高）', () => {
  const routes = scoreRoutes(
    [makeNode()],
    [
      makeHarness({
        models: [makeModel({ id: 'hot-model' }), makeModel({ id: 'cold-model' })],
      }),
    ],
    { activeOnModel: { 'hot-model': 2 } },
  );
  assert.equal(routes[0].modelId, 'cold-model');
  almostEqual(routes[0].score, HEALTHY_BASE);
  almostEqual(routes[1].score, HEALTHY_BASE - 30);
  assert.match(routes[1].reasons.join(' '), /模型并发 2/);
});

test('三维负载同时存在时按扣分叠加并降序排序', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'n1' }), makeNode({ id: 'n2' })],
    [makeHarness({ id: 'h1' })],
    {
      activeOnNode: { n1: 1 },
      activeOnHarness: { h1: 2 },
      activeOnModel: { 'glm-4.7': 1 },
    },
  );
  // n1 路由：112.8 - 12 - 20 - 15 = 65.8；n2 路由：112.8 - 20 - 15 = 77.8
  almostEqual(routes[0].score, 77.8);
  assert.equal(routes[0].nodeId, 'n2');
  almostEqual(routes[1].score, 65.8);
  assert.equal(routes[1].nodeId, 'n1');
});

// ---------------------------------------------------------------------------
// ④ 硬件健康度 high_load 降权
// ---------------------------------------------------------------------------

test('低磁盘 (<5GB) 扣 45 并标记 high_load，且不加健康余量分', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'tight-disk', diskFreeGb: 3 })],
    [makeHarness()],
    {},
  );
  assert.equal(routes[0].status, 'high_load');
  almostEqual(routes[0].score, 100 - 45);
  assert.match(routes[0].reasons.join(' '), /磁盘剩余 3GB < 5GB/);
});

test('低内存 (<2GB) 扣 40 并标记 high_load', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'tight-ram', ramFreeGb: 1 })],
    [makeHarness()],
    {},
  );
  assert.equal(routes[0].status, 'high_load');
  almostEqual(routes[0].score, 100 - 40);
  assert.match(routes[0].reasons.join(' '), /内存剩余 1GB < 2GB/);
});

test('高 CPU (>85%) 扣 30 并标记 high_load', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'hot-cpu', cpuPct: 90 })],
    [makeHarness()],
    {},
  );
  assert.equal(routes[0].status, 'high_load');
  almostEqual(routes[0].score, 100 - 30);
  assert.match(routes[0].reasons.join(' '), /CPU 90% > 85%/);
});

test('健康节点获得余量加分且 status 为 healthy', () => {
  const routes = scoreRoutes([makeNode()], [makeHarness()], {});
  assert.equal(routes[0].status, 'healthy');
  almostEqual(routes[0].score, HEALTHY_BASE);
});

test('同集群中健康节点排在高负载节点之前', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'bad', diskFreeGb: 3 }), makeNode({ id: 'good' })],
    [makeHarness()],
    {},
  );
  assert.equal(routes[0].nodeId, 'good');
  assert.equal(routes[0].status, 'healthy');
  assert.equal(routes[1].status, 'high_load');
});

// ---------------------------------------------------------------------------
// ⑤ 失败冷却熔断（scoreRoutes 内部使用真实时钟，时间均基于 Date.now()）
// ---------------------------------------------------------------------------

test('recordFailure 进入 5 分钟冷却，lastError 截断至 120 字', () => {
  const tracker = new RouteHealthTracker();
  const t0 = Date.now();
  const longError = `前缀 ${'x'.repeat(300)}`;
  tracker.recordFailure('n1', 'h1', 'm1', longError, t0);

  const health = tracker.getHealth('n1', 'h1', 'm1', t0);
  assert.equal(health.coolingDown, true);
  assert.equal(health.status, 'cooldown');
  assert.equal(health.cooldownUntilMs, t0 + 5 * 60_000);
  assert.equal(health.consecutiveFailures, 1);
  assert.ok(health.lastError && health.lastError.length <= 120, 'lastError 应 <= 120 字');
  assert.ok(health.lastError!.startsWith('前缀'));

  const unknown = tracker.getHealth('nx', 'hx', 'mx', t0);
  assert.equal(unknown.coolingDown, false);
  assert.equal(unknown.recentFailures, 0);
});

test('打分：冷却中路由 -80 并标记 cooldown，附冷却原因', () => {
  const tracker = new RouteHealthTracker();
  tracker.recordFailure('node-1', 'h-1', 'glm-4.7', '上游 429 限流', Date.now());

  const routes = scoreRoutes([makeNode()], [makeHarness()], {}, tracker, null);
  assert.equal(routes[0].status, 'cooldown');
  almostEqual(routes[0].score, HEALTHY_BASE - 80);
  const reason = routes[0].reasons.find((r) => r.startsWith('冷却中:'));
  assert.ok(reason, '应包含冷却原因');
  assert.ok(reason.includes('上游 429 限流'));
});

test('冷却过期后自动恢复 healthy，仅保留窗口内失败惩罚', () => {
  const tracker = new RouteHealthTracker();
  const t0 = Date.now() - 5 * 60_000 - 1; // 冷却刚过期 1ms，事件仍在 15 分钟窗口内
  tracker.recordFailure('node-1', 'h-1', 'glm-4.7', 'boom', t0);

  const during = tracker.getHealth('node-1', 'h-1', 'glm-4.7', t0 + 1000);
  assert.equal(during.coolingDown, true);
  const after = tracker.getHealth('node-1', 'h-1', 'glm-4.7', Date.now());
  assert.equal(after.coolingDown, false);
  assert.equal(after.status, 'healthy');

  const routes = scoreRoutes([makeNode()], [makeHarness()], {}, tracker, null);
  assert.equal(routes[0].status, 'healthy');
  almostEqual(routes[0].score, HEALTHY_BASE - 8);
  assert.match(routes[0].reasons.join(' '), /窗口内失败 1 次/);
});

test('冷却边界：恰好在 cooldownUntil 时刻已解除冷却', () => {
  const tracker = new RouteHealthTracker();
  const t0 = 4_000_000;
  tracker.recordFailure('n1', 'h1', 'm1', 'err', t0);
  assert.equal(tracker.getHealth('n1', 'h1', 'm1', t0 + 5 * 60_000 - 1).coolingDown, true);
  assert.equal(tracker.getHealth('n1', 'h1', 'm1', t0 + 5 * 60_000).coolingDown, false);
});

test('recordSuccess 清零连败并立即解除冷却', () => {
  const tracker = new RouteHealthTracker();
  const t0 = Date.now() - 10_000;
  tracker.recordFailure('node-1', 'h-1', 'glm-4.7', 'err', t0);
  tracker.recordFailure('node-1', 'h-1', 'glm-4.7', 'err again', t0 + 1000);
  assert.equal(tracker.getHealth('node-1', 'h-1', 'glm-4.7', t0 + 2000).consecutiveFailures, 2);

  tracker.recordSuccess('node-1', 'h-1', 'glm-4.7', 1234, Date.now());
  const health = tracker.getHealth('node-1', 'h-1', 'glm-4.7', Date.now());
  assert.equal(health.coolingDown, false);
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(health.lastLatencyMs, 1234);
  assert.equal(health.recentSuccesses, 1);

  // 打分层面：状态恢复 healthy，但仍带窗口内失败惩罚（两次失败 -16）
  const routes = scoreRoutes([makeNode()], [makeHarness()], {}, tracker, null);
  assert.equal(routes[0].status, 'healthy');
  almostEqual(routes[0].score, HEALTHY_BASE - 16);
});

test('滑动窗口：超过 15 分钟的事件被淘汰', () => {
  const tracker = new RouteHealthTracker();
  const old = Date.now() - 16 * 60_000;
  tracker.recordFailure('n1', 'h1', 'm1', 'old failure', old);
  tracker.recordSuccess('n1', 'h1', 'm1', 100, old + 1000);

  // 15 分钟窗口内可见（用显式 nowMs 验证）
  const within = tracker.getHealth('n1', 'h1', 'm1', old + 10 * 60_000);
  assert.equal(within.recentFailures, 1);
  assert.equal(within.recentSuccesses, 1);
  assert.equal(within.lastLatencyMs, 100);

  // 窗口外全部淘汰
  const pruned = tracker.getHealth('n1', 'h1', 'm1', Date.now());
  assert.equal(pruned.recentFailures, 0);
  assert.equal(pruned.recentSuccesses, 0);
  assert.equal(pruned.lastLatencyMs, null);
});

// ---------------------------------------------------------------------------
// ⑥ 档位 / OS 亲和 / excludeRoutes / pickBestRoute
// ---------------------------------------------------------------------------

test('tier 亲和：精确匹配 +15，跨两档 -10', () => {
  const routes = scoreRoutes(
    [makeNode()],
    [
      makeHarness({
        models: [
          makeModel({ id: 'gemini-flash' }),
          makeModel({ id: 'glm-4.7' }),
          makeModel({ id: 'claude-opus-4' }),
        ],
      }),
    ],
    {},
    null,
    { tier: 'fast' },
  );
  const byModel = new Map(routes.map((r) => [r.modelId, r]));
  assert.equal(byModel.get('gemini-flash')?.tier, 'fast');
  almostEqual(byModel.get('gemini-flash')!.score, HEALTHY_BASE + 15);
  almostEqual(byModel.get('glm-4.7')!.score, HEALTHY_BASE);
  assert.equal(byModel.get('claude-opus-4')?.tier, 'strong');
  almostEqual(byModel.get('claude-opus-4')!.score, HEALTHY_BASE - 10);
  assert.equal(routes[0].modelId, 'gemini-flash');
});

test('preferOs：匹配 +20（大小写不敏感），不匹配 -20', () => {
  const routes = scoreRoutes(
    [makeNode({ id: 'win', os: 'Windows 11 Pro' }), makeNode({ id: 'linux', os: 'Linux' })],
    [makeHarness()],
    {},
    null,
    { preferOs: 'WINDOWS' },
  );
  const byNode = new Map(routes.map((r) => [r.nodeId, r]));
  almostEqual(byNode.get('win')!.score, HEALTHY_BASE + 20);
  almostEqual(byNode.get('linux')!.score, HEALTHY_BASE - 20);
  assert.equal(routes[0].nodeId, 'win');
});

test('excludeRoutes：排除首选后改派备选路由', () => {
  const nodes = [makeNode({ id: 'n1' }), makeNode({ id: 'n2' })];
  const harness = makeHarness();
  const bestKey = makeRouteKey('n1', harness.id, 'glm-4.7');

  const withoutExclude = scoreRoutes(nodes, [harness], {}, null, null);
  assert.equal(withoutExclude[0].routeKey, bestKey, '同分时按 nodeId 字典序 n1 排前');

  const excluded = scoreRoutes(nodes, [harness], {}, null, { excludeRoutes: [bestKey] });
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].nodeId, 'n2');

  const picked = pickBestRoute(nodes, [harness], {}, null, { excludeRoutes: [bestKey] });
  assert.equal(picked.best?.nodeId, 'n2');
});

test('pickBestRoute：返回 best 与最多 3 个非 cooldown 备选', () => {
  const nodes = [
    makeNode({ id: 'n1' }),
    makeNode({ id: 'n2' }),
    makeNode({ id: 'n3' }),
    makeNode({ id: 'n4' }),
    makeNode({ id: 'n5' }),
  ];
  const harness = makeHarness();

  const plain = pickBestRoute(nodes, [harness], {}, null, null);
  assert.equal(plain.best?.nodeId, 'n1');
  assert.equal(plain.alternatives.length, 3);
  assert.deepEqual(
    plain.alternatives.map((r) => r.nodeId),
    ['n2', 'n3', 'n4'],
  );

  // n2 冷却中 → 不进入备选，n3/n4/n5 顶上
  const tracker = new RouteHealthTracker();
  tracker.recordFailure('n2', harness.id, 'glm-4.7', 'cooldown case', Date.now());
  const withCooldown = pickBestRoute(nodes, [harness], {}, tracker, null);
  assert.equal(withCooldown.best?.nodeId, 'n1');
  assert.deepEqual(
    withCooldown.alternatives.map((r) => r.nodeId),
    ['n3', 'n4', 'n5'],
  );
  assert.ok(withCooldown.alternatives.every((r) => r.status !== 'cooldown'));
});

test('无任何候选时返回空结果', () => {
  assert.deepEqual(scoreRoutes([], [], {}), []);
  const picked = pickBestRoute([], [], {}, null, null);
  assert.equal(picked.best, null);
  assert.deepEqual(picked.alternatives, []);
});

// ---------------------------------------------------------------------------
// ⑨ lastError 生命周期：成功即清空 / 滑窗外过期 / 节点重连清空
// ---------------------------------------------------------------------------

test('recordSuccess 立即清空残留 lastError', () => {
  const tracker = new RouteHealthTracker();
  const t0 = 1_000_000;
  tracker.recordFailure('n1', 'h1', 'm1', '上游 503', t0);
  assert.equal(tracker.getHealth('n1', 'h1', 'm1', t0).lastError, '上游 503');

  tracker.recordSuccess('n1', 'h1', 'm1', 200, t0 + 1000);
  const health = tracker.getHealth('n1', 'h1', 'm1', t0 + 2000);
  assert.equal(health.lastError, null, '恢复成功后不应再挂历史报错');
  assert.equal(health.cooldownUntilMs, null);
  assert.equal(health.consecutiveFailures, 0);
});

test('recordFailure 超过 windowMs 后 getHealth 自动过期并清空 lastError', () => {
  const tracker = new RouteHealthTracker({ windowMs: 10 * 60_000 });
  const t0 = 2_000_000;
  tracker.recordFailure('n1', 'h1', 'm1', '陈旧错误', t0);

  const stillFresh = tracker.getHealth('n1', 'h1', 'm1', t0 + 60_000);
  assert.equal(stillFresh.lastError, '陈旧错误');
  assert.equal(stillFresh.recentFailures, 1);

  const expired = tracker.getHealth('n1', 'h1', 'm1', t0 + 11 * 60_000);
  assert.equal(expired.lastError, null, '滑窗外的陈旧错误应自动过期');
  assert.equal(expired.recentFailures, 0);
  assert.equal(expired.cooldownUntilMs, null);
});

test('clearNodeErrors 仅清空目标节点路由的残留，不影响其他节点', () => {
  const tracker = new RouteHealthTracker();
  const t0 = 3_000_000;
  tracker.recordFailure('n1', 'h1', 'm1', 'connection timeout', t0);
  tracker.recordFailure('n1', 'h1', 'm1', 'connection reset', t0 + 500);
  tracker.recordFailure('n2', 'h1', 'm1', 'other node failure', t0 + 1000);

  assert.equal(tracker.getHealth('n1', 'h1', 'm1', t0 + 2000).consecutiveFailures, 2);
  assert.equal(tracker.getHealth('n1', 'h1', 'm1', t0 + 2000).lastError, 'connection reset');

  tracker.clearNodeErrors('n1');

  const cleared = tracker.getHealth('n1', 'h1', 'm1', t0 + 3000);
  assert.equal(cleared.lastError, null);
  assert.equal(cleared.cooldownUntilMs, null);
  assert.equal(cleared.coolingDown, false);
  assert.equal(cleared.consecutiveFailures, 0);
  assert.equal(cleared.recentFailures, 0, 'failure 事件应被过滤');

  const untouched = tracker.getHealth('n2', 'h1', 'm1', t0 + 3000);
  assert.equal(untouched.lastError, 'other node failure');
  assert.equal(untouched.coolingDown, true);
  assert.equal(untouched.consecutiveFailures, 1);
  assert.equal(untouched.recentFailures, 1);
});

// ---------------------------------------------------------------------------
// ⑩ Windows + Codex read-only 沙箱规避
// ---------------------------------------------------------------------------

test('scoreRoutes：read-only 下 Windows Codex 扣 200 分，workspace-auto 不降权', () => {
  const node = makeNode({
    id: 'n-win',
    os: 'Windows',
    availableHarnesses: ['codex', 'claude-code'],
  });
  const harnesses = [
    makeHarness({ id: 'h-codex', adapterId: 'codex', models: [makeModel({ id: 'codex-mini' })] }),
    makeHarness({ id: 'h-claude', adapterId: 'claude-code', models: [makeModel({ id: 'claude-sonnet' })] }),
  ];

  const readOnly = scoreRoutes([node], harnesses, {}, null, { permissionLevel: 'read-only' });
  const codexWin = readOnly.find((r) => r.adapterId === 'codex');
  const claudeWin = readOnly.find((r) => r.adapterId === 'claude-code');
  assert.ok(codexWin && claudeWin);
  assert.ok(
    codexWin.reasons.includes('Windows 宿主不支持 Codex read-only 沙箱 (-200)'),
  );
  almostEqual(claudeWin!.score - codexWin!.score, 200);

  const explicitAuto = scoreRoutes([node], harnesses, {}, null, { permissionLevel: 'workspace-auto' });
  const codexAuto = explicitAuto.find((r) => r.adapterId === 'codex');
  const claudeAuto = explicitAuto.find((r) => r.adapterId === 'claude-code');
  assert.ok(codexAuto && claudeAuto);
  almostEqual(codexAuto!.score, claudeAuto!.score);
  assert.ok(!codexAuto!.reasons.some((r) => r.includes('(-200)')));

  const omitted = scoreRoutes([node], harnesses, {}, null, null);
  const codexOmitted = omitted.find((r) => r.adapterId === 'codex');
  assert.ok(codexOmitted);
  assert.ok(!codexOmitted!.reasons.some((r) => r.includes('(-200)')));
});

test('pickBestRoute：read-only 下优先选 Claude Code / Linux，备选不含 Windows Codex', () => {
  const winNode = makeNode({
    id: 'n-win',
    os: 'WIN32',
    availableHarnesses: ['codex', 'claude-code'],
  });
  const linuxNode = makeNode({
    id: 'n-linux',
    os: 'Linux',
    availableHarnesses: ['codex'],
  });
  const harnesses = [
    makeHarness({ id: 'h-codex-win', adapterId: 'codex', boundNodeId: 'n-win', models: [makeModel({ id: 'codex-mini' })] }),
    makeHarness({ id: 'h-claude-win', adapterId: 'claude-code', boundNodeId: 'n-win', models: [makeModel({ id: 'claude-sonnet' })] }),
    makeHarness({ id: 'h-codex-linux', adapterId: 'codex', boundNodeId: 'n-linux', models: [makeModel({ id: 'codex-mini' })] }),
  ];

  const picked = pickBestRoute([winNode, linuxNode], harnesses, {}, null, { permissionLevel: 'read-only' });
  assert.ok(picked.best);
  assert.ok(!(picked.best!.nodeId === 'n-win' && picked.best!.adapterId === 'codex'));
  assert.equal(picked.best!.nodeId, 'n-linux');
  assert.ok(
    picked.alternatives.every((r) => !(r.nodeId === 'n-win' && r.adapterId === 'codex')),
    'Windows Codex 不应出现在备选中',
  );
  assert.ok(picked.alternatives.some((r) => r.adapterId === 'claude-code'));

  const autoPicked = pickBestRoute([winNode, linuxNode], harnesses, {}, null, { permissionLevel: 'workspace-auto' });
  assert.ok(
    autoPicked.alternatives.some((r) => r.nodeId === 'n-win' && r.adapterId === 'codex'),
    'workspace-auto 下 Windows Codex 仍可作为备选',
  );
});

// ---------------------------------------------------------------------------
// 派发池实时配额权重
// ---------------------------------------------------------------------------

test('配额权重：默认 50 不加减分且不产生多余 reason，80 相对 20 获得 +36 分差', () => {
  const node = makeNode({ id: 'n1', availableHarnesses: ['claude-code'] });
  const harnesses = [
    makeHarness({ id: 'h-high', models: [makeModel({ id: 'm-1', weight: 80 })] }),
    makeHarness({ id: 'h-mid', models: [makeModel({ id: 'm-1', weight: 50 })] }),
    makeHarness({ id: 'h-unset', models: [makeModel({ id: 'm-1' })] }),
    makeHarness({ id: 'h-low', models: [makeModel({ id: 'm-1', weight: 20 })] }),
  ];

  const scored = scoreRoutes([node], harnesses, {}, null, null);
  const byHarness = new Map(scored.map((r) => [r.harnessId, r]));

  assert.equal(scored[0].harnessId, 'h-high');
  assert.equal(scored[scored.length - 1].harnessId, 'h-low');

  assert.equal(byHarness.get('h-high')!.weight, 80);
  assert.equal(byHarness.get('h-mid')!.weight, 50);
  assert.equal(byHarness.get('h-unset')!.weight, 50);
  assert.equal(byHarness.get('h-low')!.weight, 20);

  almostEqual(byHarness.get('h-high')!.score, HEALTHY_BASE + 18);
  almostEqual(byHarness.get('h-mid')!.score, HEALTHY_BASE);
  almostEqual(byHarness.get('h-unset')!.score, HEALTHY_BASE);
  almostEqual(byHarness.get('h-low')!.score, HEALTHY_BASE - 18);
  almostEqual(byHarness.get('h-high')!.score - byHarness.get('h-low')!.score, 36);

  assert.ok(byHarness.get('h-high')!.reasons.some((r) => r === '配额权重 +18 (80)'));
  assert.ok(byHarness.get('h-low')!.reasons.some((r) => r === '配额权重 -18 (20)'));
  assert.ok(!byHarness.get('h-mid')!.reasons.some((r) => r.includes('配额权重')));
  assert.ok(!byHarness.get('h-unset')!.reasons.some((r) => r.includes('配额权重')));
});

test('配额权重：满分加分 (+30) 不会压过冷却故障节点 (-80)', () => {
  const node = makeNode({ id: 'n1', availableHarnesses: ['claude-code'] });
  const harnesses = [
    makeHarness({ id: 'h-cool', models: [makeModel({ id: 'm-1', weight: 100 })] }),
    makeHarness({ id: 'h-healthy', models: [makeModel({ id: 'm-1', weight: 0 })] }),
  ];
  const tracker = new RouteHealthTracker({ cooldownMs: 60_000 });
  tracker.recordFailure('n1', 'h-cool', 'm-1', '503 upstream');

  const picked = pickBestRoute([node], harnesses, {}, tracker, null);
  assert.ok(picked.best);
  assert.equal(picked.best!.harnessId, 'h-healthy');
  assert.equal(picked.best!.status, 'healthy');
  assert.equal(picked.best!.weight, 0);
  almostEqual(picked.best!.score, HEALTHY_BASE - 30);

  const scored = scoreRoutes([node], harnesses, {}, tracker, null);
  const cool = scored.find((r) => r.harnessId === 'h-cool');
  assert.ok(cool);
  assert.equal(cool!.status, 'cooldown');
  almostEqual(cool!.score, HEALTHY_BASE - 80 + 30);
});
