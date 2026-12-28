import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { OperatorWarning } from '@super-agent/protocol';
import { sortOperators, type SortableOperator } from '../src/lib/operator-sort.ts';

function operator(id: string, overrides: Partial<SortableOperator> = {}): SortableOperator {
  return {
    id,
    status: 'idle',
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function warning(id: string): Record<string, OperatorWarning> {
  return {
    [id]: {
      sessionId: id,
      projectId: 'project-1',
      kind: 'long_running',
      detail: 'still running',
      action: 'WARN_COMMANDER',
      elapsedMs: 60_000,
      toolCalls: 3,
      failedToolCalls: 0,
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
  };
}

const ids = (list: SortableOperator[]) => list.map((item) => item.id);

describe('sortOperators', () => {
  it('keeps pinned idle/done Operators above unpinned running Operators with warnings', () => {
    const list = [
      operator('unpinned-running-warn', {
        status: 'running',
        updatedAt: '2026-01-03T00:00:00.000Z',
      }),
      operator('pinned-idle', {
        status: 'idle',
        pinned: true,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      operator('pinned-done', {
        status: 'done',
        pinned: true,
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];

    const sorted = sortOperators(list, warning('unpinned-running-warn'));
    assert.deepEqual(ids(sorted), ['pinned-done', 'pinned-idle', 'unpinned-running-warn']);
  });

  it('orders both-pinned Operators by running+warning and then recency', () => {
    const list = [
      operator('pinned-warn-older', {
        status: 'running',
        pinned: true,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      operator('pinned-newer', {
        status: 'done',
        pinned: true,
        updatedAt: '2026-01-03T00:00:00.000Z',
      }),
      operator('pinned-older', {
        status: 'idle',
        pinned: true,
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];

    const sorted = sortOperators(list, warning('pinned-warn-older'));
    assert.deepEqual(ids(sorted), ['pinned-warn-older', 'pinned-newer', 'pinned-older']);
  });

  it('preserves running+warning first and then recency when all are unpinned', () => {
    const list = [
      operator('idle-newest', {
        status: 'idle',
        updatedAt: '2026-01-04T00:00:00.000Z',
      }),
      operator('warn-older', {
        status: 'running',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      operator('warn-newer', {
        status: 'running',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    const warnings = {
      ...warning('warn-older'),
      ...warning('warn-newer'),
    };

    const sorted = sortOperators(list, warnings);
    assert.deepEqual(ids(sorted), ['warn-newer', 'warn-older', 'idle-newest']);
  });

  it('moves an Operator back to its normal position after unpinning', () => {
    const warnings = warning('running-warn');
    const list = [
      operator('pinned-idle', { pinned: true, updatedAt: '2026-01-01T00:00:00.000Z' }),
      operator('running-warn', { status: 'running', updatedAt: '2026-01-03T00:00:00.000Z' }),
      operator('idle-newer', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    ];

    assert.deepEqual(ids(sortOperators(list, warnings)), [
      'pinned-idle',
      'running-warn',
      'idle-newer',
    ]);

    const unpinned = list.map((item) =>
      item.id === 'pinned-idle' ? { ...item, pinned: false } : item,
    );
    assert.deepEqual(ids(sortOperators(unpinned, warnings)), [
      'running-warn',
      'idle-newer',
      'pinned-idle',
    ]);
  });
});
