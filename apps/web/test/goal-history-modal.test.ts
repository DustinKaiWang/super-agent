import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const { GoalHistoryModalPanel } = await import(
  '../src/components/goal/GoalHistoryModal.tsx'
);
const { setLang } = await import('../src/i18n/index.ts');
setLang('zh');

function makeGoal(overrides: Partial<GoalSummary> = {}): GoalSummary {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: '历史任务',
    status: 'merged',
    objective: '目标说明',
    baseBranch: 'dev',
    integrationBranch: 'sa/goal-1',
    pauseReason: null,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T01:30:00.000Z',
    completedAt: '2026-03-01T01:30:00.000Z',
    ...overrides,
  };
}

/** Collect all React elements of a given intrinsic tag name from a rendered tree. */
function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = [],
): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (!React.isValidElement(node)) return out;
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as React.ReactNode, predicate, out);
  }
  return out;
}

test('GoalHistoryModalPanel renders merged and aborted entries and filters out active goals', () => {
  const html = renderToStaticMarkup(
    React.createElement(GoalHistoryModalPanel, {
      goals: [
        makeGoal({ id: 'g-active', title: '进行中任务', status: 'running' }),
        makeGoal({
          id: 'g-merged',
          title: '已完成合入任务',
          status: 'merged',
          integrationBranch: 'sa/goal-merged',
        }),
        makeGoal({
          id: 'g-aborted',
          title: '已中止历史任务',
          status: 'aborted',
          integrationBranch: null,
        }),
      ],
      onOpenReport: () => {},
      onOpenPlan: () => {},
      onOpenGoalChat: () => {},
      onClose: () => {},
    }),
  );

  assert.match(html, /长程任务历史/);
  assert.match(html, /已完成合入任务/);
  assert.match(html, /已合入/);
  assert.match(html, /sa\/goal-merged/);
  assert.match(html, /已中止历史任务/);
  assert.match(html, /已中止/);
  assert.doesNotMatch(html, /进行中任务/);
  assert.match(html, /查看报告/);
  assert.match(html, /查看计划/);
  assert.match(html, /进入对话/);
  assert.match(html, /ghm-count">2</);
});

test('GoalHistoryModalPanel shows empty state when no terminal goals exist', () => {
  const html = renderToStaticMarkup(
    React.createElement(GoalHistoryModalPanel, {
      goals: [makeGoal({ id: 'g-running', title: '执行中', status: 'running' })],
      onOpenReport: () => {},
      onOpenPlan: () => {},
      onOpenGoalChat: () => {},
      onClose: () => {},
    }),
  );

  assert.match(html, /暂无历史长程任务/);
  assert.doesNotMatch(html, /查看报告/);
  assert.doesNotMatch(html, /ghm-count/);
});

test('GoalHistoryModalPanel action buttons close the modal and invoke matching callbacks', () => {
  const calls: string[] = [];
  let captured: React.ReactNode = null;
  function Probe() {
    captured = GoalHistoryModalPanel({
      goals: [makeGoal({ id: 'goal-xyz', title: '归档目标', status: 'merged' })],
      onOpenReport: (id) => calls.push(`report:${id}`),
      onOpenPlan: (id) => calls.push(`plan:${id}`),
      onOpenGoalChat: (id) => calls.push(`chat:${id}`),
      onClose: () => calls.push('close'),
    });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));

  const buttons = findElements(
    captured,
    (el) => el.type === 'button' && typeof el.props.onClick === 'function',
  );
  const byText = (label: string) => {
    const found = buttons.find((btn) => btn.props.children === label);
    assert.ok(found, `missing button "${label}"`);
    return found.props.onClick as () => void;
  };

  byText('查看报告')();
  assert.deepEqual(calls.splice(0), ['close', 'report:goal-xyz']);

  byText('查看计划')();
  assert.deepEqual(calls.splice(0), ['close', 'plan:goal-xyz']);

  byText('进入对话')();
  assert.deepEqual(calls.splice(0), ['close', 'chat:goal-xyz']);
});
