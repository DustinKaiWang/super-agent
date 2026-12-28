import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  deriveCommanderPoolFromHarnessIds,
  getCommanderPoolHarnesses,
  getHarnessDefaultModelId,
  isHarnessInCommanderPool,
  resolveCommanderPoolEntries,
  type CommanderPoolHarnessLike,
} from '../src/utils/commander-pool';

const harness = (over: Partial<CommanderPoolHarnessLike> & { id: string }): CommanderPoolHarnessLike => ({
  name: over.id,
  enabled: true,
  availability: 'available',
  models: [{ id: 'm1', name: 'M1', enabled: true }],
  ...over,
});

/** 纯 CLI 引擎：模型表为空，模型名只能回退成 modelId。 */
const antigravity = (): CommanderPoolHarnessLike => ({
  id: 'antigravity-pi7lj5',
  name: 'Antigravity',
  adapterId: 'antigravity',
  nodeId: 'node-local',
  mode: 'cli',
  enabled: true,
  availability: 'available',
  models: [],
});

const deepseek = (): CommanderPoolHarnessLike => ({
  id: 'deepseek-akeejf',
  name: 'DeepSeek',
  adapterId: 'deepseek',
  nodeId: 'node-remote',
  mode: 'sdk',
  enabled: true,
  availability: 'available',
  models: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true },
    { id: 'deepseek-v4.1-pro', name: 'DeepSeek V4.1 Pro', enabled: true },
  ],
});

describe('resolveCommanderPoolEntries — 精确 (harnessId, modelId) 池', () => {
  it('antigravity CLI 引擎 models: [] 时条目照常保留，模型名回退 modelId 且 available 为 true', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
      ],
      harnesses: [antigravity(), deepseek()],
    });

    assert.equal(items.length, 2);

    const ag = items[0];
    assert.equal(ag.key, 'antigravity-pi7lj5::gemini-4-neon-high');
    assert.equal(ag.harnessId, 'antigravity-pi7lj5');
    assert.equal(ag.modelId, 'gemini-4-neon-high');
    // models: [] → 模型名回退 modelId，而不是把整条目丢掉。
    assert.equal(ag.modelName, 'gemini-4-neon-high');
    assert.equal(ag.harnessName, 'Antigravity');
    assert.equal(ag.adapterId, 'antigravity');
    assert.equal(ag.mode, 'cli');
    assert.equal(ag.nodeId, 'node-local');
    assert.equal(ag.available, true);
    // 空模型表不再被当成"无可用模型"过滤掉。
    assert.equal(ag.isCurrent, false);
    assert.equal(ag.isDefault, false);
    assert.equal(ag.isOutsidePool, false);

    const ds = items[1];
    assert.equal(ds.modelName, 'DeepSeek V4.1 Flash');
    assert.equal(ds.mode, 'sdk');
  });

  it('同一 harnessId 下多个不同 modelId 各自独立成行，且保持池内顺序', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-pro' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
      ],
      harnesses: [deepseek()],
    });

    assert.deepEqual(
      items.map((i) => i.key),
      ['deepseek-akeejf::deepseek-v4.1-pro', 'deepseek-akeejf::deepseek-v4.1-flash'],
    );
    assert.deepEqual(
      items.map((i) => i.modelName),
      ['DeepSeek V4.1 Pro', 'DeepSeek V4.1 Flash'],
    );
    // 两条都指向同一个引擎，各自独立。
    assert.equal(items[0].harnessId, items[1].harnessId);
    assert.notEqual(items[0].modelId, items[1].modelId);
  });

  it('池内重复条目去重，保留首次出现的顺序', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
        { harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' },
      ],
      harnesses: [antigravity(), deepseek()],
    });
    assert.deepEqual(
      items.map((i) => i.key),
      ['antigravity-pi7lj5::gemini-4-neon-high', 'deepseek-akeejf::deepseek-v4.1-flash'],
    );
  });

  it('isDefault / isCurrent 标记准确', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-pro' },
      ],
      harnesses: [antigravity(), deepseek()],
      defaultHarnessId: 'antigravity-pi7lj5',
      defaultModelId: 'gemini-4-neon-high',
      currentHarnessId: 'deepseek-akeejf',
      currentModelId: 'deepseek-v4.1-pro',
    });

    assert.deepEqual(
      items.map((i) => [i.key, i.isDefault, i.isCurrent, i.isOutsidePool]),
      [
        ['antigravity-pi7lj5::gemini-4-neon-high', true, false, false],
        ['deepseek-akeejf::deepseek-v4.1-flash', false, false, false],
        ['deepseek-akeejf::deepseek-v4.1-pro', false, true, false],
      ],
    );
  });

  it('同一 harnessId 下只有与默认 modelId 匹配的那条被标 default', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-pro' },
      ],
      harnesses: [deepseek()],
      defaultHarnessId: 'deepseek-akeejf',
      defaultModelId: 'deepseek-v4.1-pro',
    });
    assert.deepEqual(
      items.map((i) => i.isDefault),
      [false, true],
    );
  });

  it('默认 harness 与 model 同时不匹配时不算 default（跨引擎同模型名不误判）', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'antigravity-pi7lj5', modelId: 'shared-model' },
        { harnessId: 'deepseek-akeejf', modelId: 'shared-model' },
      ],
      harnesses: [antigravity(), deepseek()],
      defaultHarnessId: 'deepseek-akeejf',
      defaultModelId: 'shared-model',
    });
    assert.deepEqual(
      items.map((i) => i.isDefault),
      [false, true],
    );
  });

  it('当前绑定模型不在池内时前置插入并标记 isOutsidePool', () => {
    const items = resolveCommanderPoolEntries({
      pool: [{ harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' }],
      harnesses: [antigravity(), deepseek()],
      currentHarnessId: 'deepseek-akeejf',
      currentModelId: 'deepseek-v4.1-pro',
    });

    assert.equal(items.length, 2);
    assert.equal(items[0].key, 'deepseek-akeejf::deepseek-v4.1-pro');
    assert.equal(items[0].isCurrent, true);
    assert.equal(items[0].isOutsidePool, true);
    assert.equal(items[0].modelName, 'DeepSeek V4.1 Pro');
    assert.equal(items[0].available, true);

    assert.equal(items[1].key, 'antigravity-pi7lj5::gemini-4-neon-high');
    assert.equal(items[1].isCurrent, false);
    assert.equal(items[1].isOutsidePool, false);
  });

  it('当前绑定已在池内时不会重复插入，也不会标 isOutsidePool', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'antigravity-pi7lj5', modelId: 'gemini-4-neon-high' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
      ],
      harnesses: [antigravity(), deepseek()],
      currentHarnessId: 'deepseek-akeejf',
      currentModelId: 'deepseek-v4.1-flash',
    });
    assert.equal(items.length, 2);
    assert.equal(items.some((i) => i.isOutsidePool), false);
    assert.equal(items[1].isCurrent, true);
  });

  it('引擎配置缺失的池条目仍保留，但标记不可用并带出缺省理由', () => {
    const items = resolveCommanderPoolEntries({
      pool: [{ harnessId: 'ghost-harness', modelId: 'ghost-model' }],
      harnesses: [deepseek()],
    });

    assert.equal(items.length, 1);
    assert.equal(items[0].harnessName, 'ghost-harness');
    assert.equal(items[0].modelName, 'ghost-model');
    assert.equal(items[0].adapterId, '');
    assert.equal(items[0].mode, '');
    assert.equal(items[0].nodeId, '');
    assert.equal(items[0].available, false);
  });

  it('停用或离线的引擎条目标记 available: false 且透出 unavailableReason', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: 'h-disabled', modelId: 'm' },
        { harnessId: 'h-offline', modelId: 'm' },
      ],
      harnesses: [
        harness({ id: 'h-disabled', enabled: false }),
        harness({ id: 'h-offline', availability: 'unavailable', unavailableReason: '节点离线' }),
      ],
    });
    assert.equal(items[0].available, false);
    assert.equal(items[1].available, false);
    assert.equal(items[1].unavailableReason, '节点离线');
  });

  it('池为空数组时回退为「全局默认 + 当前绑定」去重，永不返回空列表', () => {
    const items = resolveCommanderPoolEntries({
      pool: [],
      harnesses: [antigravity(), deepseek()],
      defaultHarnessId: 'deepseek-akeejf',
      defaultModelId: 'deepseek-v4.1-flash',
      currentHarnessId: 'antigravity-pi7lj5',
      currentModelId: 'gemini-4-neon-high',
    });

    assert.deepEqual(
      items.map((i) => i.key),
      ['deepseek-akeejf::deepseek-v4.1-flash', 'antigravity-pi7lj5::gemini-4-neon-high'],
    );
    assert.equal(items[0].isDefault, true);
    assert.equal(items[1].isCurrent, true);
    // 兼容回退路径上这两条都来自显式绑定，不算"池外"。
    assert.equal(items.some((i) => i.isOutsidePool), false);
  });

  it('池为空、无默认/当前绑定时按引擎可用模型兜底，仍不为空', () => {
    const items = resolveCommanderPoolEntries({
      pool: undefined,
      harnesses: [antigravity(), deepseek()],
    });
    assert.deepEqual(
      items.map((i) => i.key),
      ['deepseek-akeejf::deepseek-v4.1-flash', 'deepseek-akeejf::deepseek-v4.1-pro'],
    );
  });

  it('默认与当前绑定为同一条时去重为一条', () => {
    const items = resolveCommanderPoolEntries({
      pool: [],
      harnesses: [deepseek()],
      defaultHarnessId: 'deepseek-akeejf',
      defaultModelId: 'deepseek-v4.1-flash',
      currentHarnessId: 'deepseek-akeejf',
      currentModelId: 'deepseek-v4.1-flash',
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].isDefault, true);
    assert.equal(items[0].isCurrent, true);
  });

  it('空池 + 无引擎配置时返回空数组而不抛错', () => {
    assert.deepEqual(resolveCommanderPoolEntries({ pool: [], harnesses: [] }), []);
    assert.deepEqual(resolveCommanderPoolEntries({ pool: null, harnesses: null }), []);
  });

  it('池条目里的空白 harnessId / modelId 被忽略', () => {
    const items = resolveCommanderPoolEntries({
      pool: [
        { harnessId: '  ', modelId: 'm' },
        { harnessId: 'h1', modelId: '' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
      ],
      harnesses: [deepseek()],
    });
    assert.deepEqual(
      items.map((i) => i.key),
      ['deepseek-akeejf::deepseek-v4.1-flash'],
    );
  });

  it('池外当前绑定若引擎缺失，仍保留并标记不可用', () => {
    const items = resolveCommanderPoolEntries({
      pool: [{ harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' }],
      harnesses: [deepseek()],
      currentHarnessId: 'ghost-harness',
      currentModelId: 'ghost-model',
    });
    assert.equal(items.length, 2);
    assert.equal(items[0].key, 'ghost-harness::ghost-model');
    assert.equal(items[0].isOutsidePool, true);
    assert.equal(items[0].isCurrent, true);
    assert.equal(items[0].available, false);
  });
});

describe('deriveCommanderPoolFromHarnessIds — 过渡期 harness 维度池 → 精确条目', () => {
  it('把旧版 harness 维度池展开成每条可用模型的精确条目，保序去重', () => {
    assert.deepEqual(deriveCommanderPoolFromHarnessIds([antigravity(), deepseek()], ['deepseek-akeejf', 'deepseek-akeejf']), [
      { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-flash' },
      { harnessId: 'deepseek-akeejf', modelId: 'deepseek-v4.1-pro' },
    ]);
  });

  it('池为空 / 未配置 / 引擎缺失时返回空数组（交由 resolve 的兼容回退接管）', () => {
    assert.deepEqual(deriveCommanderPoolFromHarnessIds([deepseek()], null), []);
    assert.deepEqual(deriveCommanderPoolFromHarnessIds([deepseek()], []), []);
    assert.deepEqual(deriveCommanderPoolFromHarnessIds(null, ['deepseek-akeejf']), []);
    assert.deepEqual(deriveCommanderPoolFromHarnessIds([deepseek()], ['ghost']), []);
  });

  it('停用 / 离线引擎不展开', () => {
    assert.deepEqual(
      deriveCommanderPoolFromHarnessIds(
        [harness({ id: 'h-disabled', enabled: false }), harness({ id: 'h-offline', availability: 'unavailable' })],
        ['h-disabled', 'h-offline'],
      ),
      [],
    );
  });
});

/* ============================================================
   兼容保留的 harness 维度 helper（旧行为不得回退）
   ============================================================ */

describe('isHarnessInCommanderPool', () => {
  it('未配置池（null）时全量回退为池内', () => {
    assert.equal(isHarnessInCommanderPool(harness({ id: 'h1' }), null), true);
    assert.equal(isHarnessInCommanderPool(harness({ id: 'h1' }), undefined), true);
  });

  it('空池同样按全量回退，避免切换器无任何可选项', () => {
    assert.equal(isHarnessInCommanderPool(harness({ id: 'h1' }), []), true);
  });

  it('池已配置时严格按成员判定', () => {
    assert.equal(isHarnessInCommanderPool(harness({ id: 'h1' }), ['h1', 'h2']), true);
    assert.equal(isHarnessInCommanderPool(harness({ id: 'h3' }), ['h1', 'h2']), false);
  });

  it('空引擎返回 false', () => {
    assert.equal(isHarnessInCommanderPool(null, null), false);
    assert.equal(isHarnessInCommanderPool({ id: '' }, ['h1']), false);
  });
});

describe('getCommanderPoolHarnesses', () => {
  it('保留入参顺序，仅保留池内且可用的引擎', () => {
    const list = [
      harness({ id: 'h1' }),
      harness({ id: 'h2', enabled: false }),
      harness({ id: 'h3', availability: 'unavailable', unavailableReason: '节点离线' }),
      harness({ id: 'h4' }),
      harness({ id: 'h5' }),
      harness({ id: 'h6', models: [] }),
      harness({ id: 'h7', models: [{ id: 'm1', enabled: false }] }),
    ];
    const picked = getCommanderPoolHarnesses(list, ['h1', 'h2', 'h3', 'h4', 'h6', 'h7']);
    assert.deepEqual(
      picked.map((h) => h.id),
      ['h1', 'h4'],
    );
  });

  it('availability 缺省视为可用', () => {
    const list = [harness({ id: 'h1', availability: undefined })];
    assert.deepEqual(
      getCommanderPoolHarnesses(list, null).map((h) => h.id),
      ['h1'],
    );
  });

  it('池为 null 时等价于全量回退，但仍过滤停用/离线/无模型引擎', () => {
    const list = [
      harness({ id: 'h1' }),
      harness({ id: 'h2', enabled: false }),
      harness({ id: 'h3', availability: 'unavailable' }),
      harness({ id: 'h4' }),
    ];
    assert.deepEqual(
      getCommanderPoolHarnesses(list, null).map((h) => h.id),
      ['h1', 'h4'],
    );
  });

  it('入参缺失时返回空数组', () => {
    assert.deepEqual(getCommanderPoolHarnesses(null, ['h1']), []);
    assert.deepEqual(getCommanderPoolHarnesses(undefined, null), []);
  });
});

describe('getHarnessDefaultModelId', () => {
  it('优先命中 preferredModelId', () => {
    const h = harness({
      id: 'h1',
      models: [
        { id: 'm1', enabled: true },
        { id: 'm2', enabled: true },
      ],
    });
    assert.equal(getHarnessDefaultModelId(h, 'm2'), 'm2');
  });

  it('preferredModelId 不在可用模型内时回落第一个可用模型', () => {
    const h = harness({
      id: 'h1',
      models: [
        { id: 'm0', enabled: false },
        { id: 'm1', enabled: true },
        { id: 'm2', enabled: true },
      ],
    });
    assert.equal(getHarnessDefaultModelId(h, 'm0'), 'm1');
    assert.equal(getHarnessDefaultModelId(h, 'nope'), 'm1');
  });

  it('未指定 preferredModelId 时取第一个可用模型', () => {
    const h = harness({
      id: 'h1',
      models: [
        { id: 'a', enabled: true },
        { id: 'b', enabled: true },
      ],
    });
    assert.equal(getHarnessDefaultModelId(h), 'a');
    assert.equal(getHarnessDefaultModelId(h, null), 'a');
    assert.equal(getHarnessDefaultModelId(h, '  '), 'a');
  });

  it('无可用模型或引擎为空时返回空串', () => {
    assert.equal(getHarnessDefaultModelId(harness({ id: 'h1', models: [] })), '');
    assert.equal(getHarnessDefaultModelId(harness({ id: 'h1', models: [{ id: 'm', enabled: false }] })), '');
    assert.equal(getHarnessDefaultModelId(null), '');
  });
});
