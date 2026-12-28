import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalDetail, GoalPhase, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../src/api.ts';

// Components import their stylesheet for Vite; stub `.css` so Node can load it.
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
const { setLang } = await import('../src/i18n/index.ts');
setLang('zh');

function phase(overrides: Partial<GoalPhase> = {}): GoalPhase {
  return {
    id: 'phase-1',
    goalId: 'goal-1',
    seq: 0,
    title: '阶段一',
    objective: '',
    status: 'pending',
    gateType: 'auto',
    ...overrides,
  };
}

function summary(overrides: Partial<GoalSummary> = {}): GoalSummary {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: '长程任务',
    status: 'waiting_human',
    objective: '目标',
    baseBranch: 'dev',
    integrationBranch: null,
    pauseReason: null,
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

function renderExpanded(
  goal: GoalSummary,
  goalDetail: GoalDetail | null = null,
): string {
  // The expanded view is driven by the pinned localStorage flag; SSR never
  // runs effects, so stubbing window before render is enough to start open.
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
    return renderToStaticMarkup(
      React.createElement(GoalFloatingCard, {
        goals: [goal],
        selectedGoalId: goal.id,
        selectedGoalDetail: goalDetail,
        onSelectGoal: () => {},
        onGoalAction: () => {},
        onOpenPlan: () => {},
        onOpenReport: () => {},
        onOpenGoalChat: () => {},
      }),
    );
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
}

test('GoalFloatingCard renders an accessible abort button for every non-terminal status', () => {
  const nonTerminal: GoalStatus[] = [
    'draft',
    'running',
    'paused',
    'waiting_human',
    'ready_to_merge',
    'failed',
  ];
  for (const status of nonTerminal) {
    const goal = summary({ status });
    const html = renderExpanded(goal, detail(status));
    assert.match(html, /class="gfc-actionbar"/, `${status}: action bar missing`);
    assert.ok(
      html.includes('gfc-danger-btn gfc-actionbar-abort'),
      `${status}: abort button missing`,
    );
    assert.ok(html.includes('>终止<'), `${status}: abort label missing`);
  }
});

test('GoalFloatingCard omits terminal goals (merged and aborted)', () => {
  const merged = summary({ status: 'merged' });
  assert.equal(renderExpanded(merged, detail('merged')), '');

  const aborted = summary({ status: 'aborted' });
  assert.equal(renderExpanded(aborted, detail('aborted')), '');
});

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

test('clicking × dismisses a pinned card and clears persisted pin state', () => {
  const storage = new Map<string, string>([
    ['super-agent:goal-floating-pinned', '1'],
  ]);
  const removedKeys: string[] = [];
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        removedKeys.push(key);
        storage.delete(key);
      },
    },
  };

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
        states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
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
    useSyncExternalStore: (
      _subscribe: unknown,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
  };

  const renderCard = () => {
    stateIndex = 0;
    refIndex = 0;
    internals.H = mockDispatcher;
    return GoalFloatingCard({
      goals: [summary({ status: 'running' })],
      selectedGoalId: 'goal-1',
      selectedGoalDetail: detail('running'),
      onSelectGoal: () => {},
      onGoalAction: () => {},
      onOpenPlan: () => {},
      onOpenReport: () => {},
      onOpenGoalChat: () => {},
    });
  };

  try {
    const initialTree = renderCard();
    const dismissButton = findElement(
      initialTree,
      (el) => el.type === 'button' && el.props['aria-label'] === '收起',
    );
    assert.ok(dismissButton, 'dismiss button (×) should render when expanded');
    assert.equal(states[0], true, 'expanded starts true when pinned');
    assert.equal(states[1], true, 'pinned starts true from localStorage');

    (dismissButton.props.onClick as () => void)();

    assert.equal(states[0], false, 'expanded should become false after clicking ×');
    assert.equal(states[1], false, 'pinned should become false after clicking ×');
    assert.deepEqual(removedKeys, ['super-agent:goal-floating-pinned']);
    assert.equal(storage.get('super-agent:goal-floating-pinned'), undefined);

    const afterDismissTree = renderCard();
    const pillButton = findElement(
      afterDismissTree,
      (el) => el.type === 'button' && el.props.className === 'gfc-pill',
    );
    assert.ok(pillButton, 'card should render collapsed pill after clicking ×');
  } finally {
    internals.H = previousDispatcher;
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  }
});

test('blocked waiting_human goal keeps abort reachable alongside its primary action', () => {
  const goal = summary({
    status: 'waiting_human',
    pauseReason: 'guardrail_max_duration_240m_blocked',
  });
  const html = renderExpanded(
    goal,
    detail('waiting_human', {
      pauseReason: 'guardrail_max_duration_240m_blocked',
      phases: [phase({ status: 'running' })],
    }),
  );
  assert.ok(html.includes('需人工介入'));
  assert.ok(html.includes('gfc-actionbar-abort'));
  assert.ok(html.includes('>终止<'));
});

test('raw block code is shown once (alert banner) and not duplicated in the activity line', () => {
  const code = 'guardrail_max_duration_240m_blocked';
  const goal = summary({ status: 'waiting_human', pauseReason: code });
  const html = renderExpanded(
    goal,
    detail('waiting_human', {
      pauseReason: code,
      phases: [phase({ status: 'waiting_gate', title: '阶段二' })],
    }),
  );
  // Visible text nodes only (title attributes don't duplicate on screen).
  const visibleOccurrences = html.split(`>${code}<`).length - 1;
  assert.equal(visibleOccurrences, 1, 'raw block code should render once');
  const activityLine = html.match(/<div class="gfc-activity[^"]*">[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.ok(activityLine.length > 0, 'activity line should render');
  assert.equal(activityLine.includes(code), false, 'activity line repeats the code');
  assert.ok(html.includes('gfc-alert-title'));
  assert.ok(html.includes('待人工确认'));
});

test('action bar CSS wraps buttons so they are never clipped by the card edge', () => {
  const css = readFileSync(
    new URL(
      '../src/components/goal/goal-floating-card.css',
      import.meta.url,
    ),
    'utf8',
  );
  const actionbar = css.match(/\.gfc-actionbar\s*\{[^}]*\}/)?.[0] ?? '';
  assert.ok(actionbar.length > 0, '.gfc-actionbar rule missing');
  assert.match(actionbar, /display:\s*flex;/);
  assert.match(actionbar, /flex-wrap:\s*wrap;/);
  assert.match(actionbar, /gap:\s*6px;/);
  assert.match(css, /\.gfc-actionbar-abort\s*\{[^}]*margin-left:\s*auto;/);
});
