import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  getCommanderPoolHarnesses,
  getHarnessDefaultModelId,
  isHarnessInCommanderPool,
  type CommanderPoolHarnessLike,
} from '../src/utils/commander-pool';

const harness = (over: Partial<CommanderPoolHarnessLike> & { id: string }): CommanderPoolHarnessLike => ({
  name: over.id,
  enabled: true,
  availability: 'available',
  models: [{ id: 'm1', name: 'M1', enabled: true }],
  ...over,
});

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
