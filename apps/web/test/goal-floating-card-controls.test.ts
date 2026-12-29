import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalDetail, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../src/api.ts';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);

const { GoalFloatingCard } = await import(
  '../src/components/goal/GoalFloatingCard.tsx'
);
const { selectVisibleGoals } = await import(
  '../src/components/goal/goal-helpers.ts'
);
const { setLang } = await import('../src/i18n/index.ts');
setLang('zh');

function summary(overrides: Partial<GoalSummary> = {}): GoalSummary {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: '超长长程任务标题用于测试单行省略不会把图钉与关闭按钮挤出浮窗视口',
    status: 'paused',
    objective: '目标',
    baseBranch: 'dev',
    integrationBranch: null,
    pauseReason: 'commander_takeover',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    completedAt: null,
    ...overrides,
  } as GoalSummary;
}

function detail(
  status: GoalStatus,
  overrides: Partial<GoalDetail> = {},
): GoalDetail {
  return {
    ...summary({ status }),
    phases: [],
    todos: [],
    criteria: [],
    ...overrides,
  } as unknown as GoalDetail;
}

function withPinnedWindow<T>(fn: () => T): T {
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) =>
        key === 'super-agent:goal-floating-pinned' ? '1' : null,
      setItem: () => {},
      removeItem: () => {},
    },
  };
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
}

function findElement(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): React.ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) return node;
    return findElement(node.props.children as React.ReactNode, predicate);
  }
  return null;
}

test('selectVisibleGoals evicts stale summary when detailOverride is terminal', () => {
  const staleMerged = summary({ id: 'goal-1', status: 'ready_to_merge' });
  const activeOther = summary({ id: 'goal-2', status: 'running' });

  assert.deepEqual(
    selectVisibleGoals([staleMerged, activeOther], {
      id: 'goal-1',
      status: 'merged',
    }).map((g) => g.id),
    ['goal-2'],
  );
  assert.deepEqual(
    selectVisibleGoals([staleMerged], {
      id: 'goal-1',
      status: 'aborted',
    }),
    [],
  );
});

test('GoalFloatingCard omits card when selectedGoalDetail is merged despite stale summary', () => {
  const html = withPinnedWindow(() =>
    renderToStaticMarkup(
      React.createElement(GoalFloatingCard, {
        goals: [summary({ id: 'goal-1', status: 'ready_to_merge' })],
        selectedGoalId: 'goal-1',
        selectedGoalDetail: detail('merged', { id: 'goal-1' }),
        onSelectGoal: () => {},
        onGoalAction: () => {},
      }),
    ),
  );
  assert.equal(html, '');
});

test('header row pins 📌 and × in non-shrinking right action zone with wrapped badges', () => {
  const css = readFileSync(
    new URL(
      '../src/components/goal/goal-floating-card.css',
      import.meta.url,
    ),
    'utf8',
  );
  const headMain = css.match(/\.gfc-head-main\s*\{[^}]*\}/)?.[0] ?? '';
  const headBadges = css.match(/\.gfc-head-badges\s*\{[^}]*\}/)?.[0] ?? '';
  const headActions = css.match(/\.gfc-head-actions\s*\{[^}]*\}/)?.[0] ?? '';

  assert.match(headMain, /flex:\s*1\s+1\s+auto;/);
  assert.match(headMain, /min-width:\s*0;/);
  assert.match(headMain, /flex-wrap:\s*wrap;/);
  assert.match(headBadges, /flex-wrap:\s*wrap;/);
  assert.match(headActions, /flex:\s*0\s+0\s+auto;/);
  assert.match(headActions, /margin-left:\s*auto;/);

  const html = withPinnedWindow(() =>
    renderToStaticMarkup(
      React.createElement(GoalFloatingCard, {
        goals: [
          summary({ id: 'goal-1', status: 'paused', pauseReason: 'commander_takeover' }),
          summary({ id: 'goal-2', status: 'running' }),
        ],
        selectedGoalId: 'goal-1',
        selectedGoalDetail: detail('paused', {
          id: 'goal-1',
          pauseReason: 'commander_takeover',
        }),
        onSelectGoal: () => {},
        onGoalAction: () => {},
      }),
    ),
  );

  assert.ok(html.includes('class="gfc-head-main"'));
  assert.ok(html.includes('class="gfc-head-badges"'));
  assert.ok(html.includes('class="gfc-head-actions"'));
  assert.ok(html.includes('📌'));
  assert.ok(html.includes('aria-label="收起"'));
  assert.ok(html.includes('title="取消固定并收起浮窗"'));
  assert.ok(html.includes('Commander 已接手'));
});

test('GoalFloatingCard surfaces action errors instead of swallowing them', async () => {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
        H: Record<string, unknown> | null;
      };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previousDispatcher = internals.H;

  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateIndex = 0;
  let refIndex = 0;

  const mockDispatcher = {
    useState: (initial: unknown) => {
      const idx = stateIndex++;
      if (!(idx in states)) {
        states[idx] =
          typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      const setter = (next: unknown) => {
        states[idx] =
          typeof next === 'function'
            ? (next as (prev: unknown) => unknown)(states[idx])
            : next;
      };
      return [states[idx], setter];
    },
    useRef: (initial: unknown) => {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useMemo: (factory: () => unknown) => factory(),
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) =>
      getSnapshot(),
  };

  const renderCard = () =>
    withPinnedWindow(() => {
      stateIndex = 0;
      refIndex = 0;
      internals.H = mockDispatcher;
      return GoalFloatingCard({
        goals: [summary({ id: 'goal-1', status: 'running', pauseReason: null })],
        selectedGoalId: 'goal-1',
        selectedGoalDetail: detail('running', { id: 'goal-1', pauseReason: null }),
        onSelectGoal: () => {},
        onGoalAction: async () => {
          throw new Error('接手请求失败');
        },
      });
    });

  try {
    const tree = renderCard();
    const takeoverBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Commander 接手',
    );
    assert.ok(takeoverBtn, 'takeover button should render for running goal');
    (takeoverBtn.props.onClick as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const afterErrorTree = renderCard();
    const alertNode = findElement(
      afterErrorTree,
      (el) => el.type === 'div' && el.props.role === 'alert',
    );
    assert.ok(alertNode, 'inline error alert should render when action rejects');
    assert.ok(
      states.some((value) => value === '接手请求失败'),
      'error message should be stored and surfaced',
    );
  } finally {
    internals.H = previousDispatcher;
  }
});

test('App.tsx switches back to Commander on takeover and syncs summaries on detail load', () => {
  const appSrc = readFileSync(
    new URL('../src/App.tsx', import.meta.url),
    'utf8',
  );
  const actionBlock = appSrc.slice(
    appSrc.indexOf('const handleGoalAction = async'),
    appSrc.indexOf('const handleStopActive = () =>'),
  );
  assert.match(actionBlock, /takeover:\s*'已交接回 Commander，正在唤醒主对话'/);
  assert.match(actionBlock, /if\s*\(\s*action\s*===\s*'takeover'\s*\)\s*\{[\s\S]*closeGoalChat\(\);[\s\S]*setView\('commander'\);/);
  assert.match(actionBlock, /upsertGoalSummary\(prev,\s*detail\.goal,\s*activeProjectIdRef\.current\)/);

  const selectGoalBlock = appSrc.slice(
    appSrc.indexOf('const handleSelectGoal = useCallback'),
    appSrc.indexOf('const closeGoalChat = useCallback'),
  );
  assert.match(selectGoalBlock, /upsertGoalSummary\(prev,\s*res\.goal,\s*activeProjectIdRef\.current\)/);

  const cardSrc = readFileSync(
    new URL('../src/components/goal/GoalFloatingCard.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(cardSrc.includes('.catch(() => undefined)'), false);
  assert.match(cardSrc, /isTerminal\s*&&\s*\([\s\S]*\{t\('关闭'\)\}/);
});
