import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeEngineAvailability,
  nodeDispatchError,
  type NodeAvailabilityInput,
} from '../src/index.ts';

function node(overrides: Partial<NodeAvailabilityInput> & { id: string }): NodeAvailabilityInput {
  return {
    enabled: true,
    status: 'online',
    ...overrides,
  };
}

test('engine disabled is always unavailable', () => {
  const res = computeEngineAvailability({
    enabled: false,
    targetNodeIds: ['n1'],
    nodes: [node({ id: 'n1' })],
  });
  assert.equal(res.availability, 'unavailable');
  assert.equal(res.unavailableReason, '已停用');
  assert.deepEqual(res.availableNodes, []);
});

test('single bound online node is available (no per-node slot cap)', () => {
  const res = computeEngineAvailability({
    enabled: true,
    targetNodeIds: ['n1'],
    nodes: [node({ id: 'n1' })],
  });
  assert.equal(res.availability, 'available');
  assert.equal(res.unavailableReason, undefined);
  assert.deepEqual(res.availableNodes, ['n1']);
});

test('single bound node offline is unavailable with reason', () => {
  const res = computeEngineAvailability({
    enabled: true,
    targetNodeIds: ['n1'],
    nodes: [node({ id: 'n1', status: 'offline' })],
  });
  assert.equal(res.availability, 'unavailable');
  assert.equal(res.unavailableReason, '绑定节点离线');
  assert.deepEqual(res.availableNodes, []);
});

test('single bound node disabled is unavailable with reason', () => {
  const res = computeEngineAvailability({
    enabled: true,
    targetNodeIds: ['n1'],
    nodes: [node({ id: 'n1', enabled: false })],
  });
  assert.equal(res.availability, 'unavailable');
  assert.equal(res.unavailableReason, '绑定节点已停用');
  assert.deepEqual(res.availableNodes, []);
});

test('multiple nodes with one offline still available on the online node', () => {
  const res = computeEngineAvailability({
    enabled: true,
    targetNodeIds: ['n1', 'n2'],
    nodes: [node({ id: 'n1' }), node({ id: 'n2', status: 'offline' })],
  });
  assert.equal(res.availability, 'available');
  assert.deepEqual(res.availableNodes, ['n1']);
});

test('no candidate nodes is unavailable', () => {
  const res = computeEngineAvailability({ enabled: true, targetNodeIds: [], nodes: [] });
  assert.equal(res.availability, 'unavailable');
  assert.equal(res.unavailableReason, '无可用在线节点');
});

test('missing bound node is unavailable', () => {
  const res = computeEngineAvailability({ enabled: true, targetNodeIds: ['ghost'], nodes: [] });
  assert.equal(res.availability, 'unavailable');
  assert.equal(res.unavailableReason, '绑定节点不存在');
});

test('node dispatch guard rejects disabled, offline and missing nodes', () => {
  assert.equal(nodeDispatchError(null), '目标节点不存在，禁止派单');
  assert.match(
    nodeDispatchError({ id: 'n1', name: 'node-1', enabled: false, status: 'online' }) ?? '',
    /已停用/,
  );
  assert.match(
    nodeDispatchError({ id: 'n1', name: 'node-1', enabled: true, status: 'offline' }) ?? '',
    /离线/,
  );
  assert.equal(nodeDispatchError({ id: 'n1', name: 'node-1', enabled: true, status: 'online' }), null);
});
