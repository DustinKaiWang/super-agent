import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type {
  GoalCriterion,
  GoalDetail,
  GoalEvent,
  GoalPhase,
  GoalTodo,
  GoalUsageSummary,
} from '@super-agent/protocol';
import {
  allRequiredCriteriaPassed,
  buildHistoryDetailMetrics,
  buildHistoryRowMeta,
  canCommanderTakeover,
  canExtendGoalDuration,
  canHandBackToAuto,
  canMergeGoal,
  computeGoalActivitySummary,
  computePhaseProgress,
  computeRequiredCriteriaStats,
  computeTodoProgress,
  GOAL_ACTIVITY_STALE_MS,
  formatGoalActiveBudget,
  formatGoalActivityPulse,
  formatGoalRecentTransitions,
  countActiveOperators,
  formatGoalBranch,
  formatGoalCost,
  formatGoalDateTime,
  formatGoalDurationMs,
  formatGoalElapsed,
  formatGoalGuardrails,
  formatGoalShortDate,
  formatGoalTokens,
  goalActiveElapsedMs,
  goalActivitySummary,
  goalAttentionHint,
  goalAvailableActions,
  goalBanner,
  goalCanAbort,
  goalControlActionLabel,
  goalEventKindLabel,
  goalEventKindTone,
  goalExtendDurationParams,
  goalHasReport,
  goalPauseReasonLabel,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  goalStatusToneClass,
  isCommanderTakeover,
  isGoalActive,
  needsHumanDecision,
  resolveGoalAlertBanner,
  selectVisibleGoals,
  textToLines,
  truncateGoalText,
} from '../src/components/goal/goal-helpers.ts';
import { setLang } from '../src/i18n/index.ts';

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

function todo(overrides: Partial<GoalTodo> = {}): GoalTodo {
  return {
    id: 'todo-1',
    goalId: 'goal-1',
    seq: 0,
    title: '待办',
    status: 'pending',
    createdBy: 'runner',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function criterion(overrides: Partial<GoalCriterion> = {}): GoalCriterion {
  return {
    id: 'criterion-1',
    goalId: 'goal-1',
    seq: 0,
    title: '验收项',
    kind: 'command',
    required: true,
    status: 'pending',
    ...overrides,
  };
}

describe('goal progress helpers', () => {
  it('counts done and skipped phases as completed', () => {
    const progress = computePhaseProgress([
      phase({ id: 'p1', status: 'done' }),
      phase({ id: 'p2', status: 'skipped' }),
      phase({ id: 'p3', status: 'running' }),
    ]);
    assert.deepEqual(progress, { completed: 2, total: 3, percent: 67, label: '2/3' });
  });

  it('returns zeroed progress for empty phase/todo lists', () => {
    assert.deepEqual(computePhaseProgress([]), {
      completed: 0,
      total: 0,
      percent: 0,
      label: '0/0',
    });
    assert.deepEqual(computeTodoProgress([]), {
      completed: 0,
      total: 0,
      percent: 0,
      label: '0/0',
    });
  });

  it('counts todo progress and active operators distinctly', () => {
    const todos = [
      todo({ id: 't1', status: 'done' }),
      todo({ id: 't2', status: 'in_progress', operatorSessionId: 'op-1' }),
      todo({ id: 't3', status: 'in_progress', operatorSessionId: 'op-1' }),
      todo({ id: 't4', status: 'in_progress', operatorSessionId: 'op-2' }),
      todo({ id: 't5', status: 'blocked', operatorSessionId: 'op-3' }),
      todo({ id: 't6', status: 'in_progress' }),
    ];
    assert.deepEqual(computeTodoProgress(todos), {
      completed: 1,
      total: 6,
      percent: 17,
      label: '1/6',
    });
    assert.equal(countActiveOperators(todos), 2);
  });
});

describe('required criteria gating', () => {
  it('only requires required criteria to pass', () => {
    const criteria = [
      criterion({ id: 'c1', required: true, status: 'passed' }),
      criterion({ id: 'c2', required: false, status: 'failed' }),
      criterion({ id: 'c3', required: true, status: 'pending' }),
    ];
    const stats = computeRequiredCriteriaStats(criteria);
    assert.deepEqual(stats, {
      passed: 1,
      failed: 0,
      pending: 1,
      total: 2,
      allPassed: false,
    });
    assert.equal(allRequiredCriteriaPassed(criteria), false);
  });

  it('treats an empty required set as vacuously passed and tracks failures', () => {
    assert.equal(
      allRequiredCriteriaPassed([criterion({ required: false, status: 'failed' })]),
      true,
    );
    assert.deepEqual(
      computeRequiredCriteriaStats([criterion({ status: 'failed' })]),
      { passed: 0, failed: 1, pending: 0, total: 1, allPassed: false },
    );
  });

  it('allows merge only when ready_to_merge and required criteria passed', () => {
    assert.equal(
      canMergeGoal({ status: 'ready_to_merge', criteria: [criterion({ status: 'passed' })] }),
      true,
    );
    assert.equal(
      canMergeGoal({ status: 'ready_to_merge', criteria: [criterion({ status: 'pending' })] }),
      false,
    );
    assert.equal(
      canMergeGoal({ status: 'waiting_human', criteria: [criterion({ status: 'passed' })] }),
      false,
    );
  });
});

describe('goal status flow and action visibility', () => {
  it('maps statuses to low-saturation tones and labels', () => {
    assert.equal(goalStatusTone('running'), 'info');
    assert.equal(goalStatusTone('paused'), 'warn');
    assert.equal(goalStatusTone('waiting_human'), 'warn');
    assert.equal(goalStatusTone('ready_to_merge'), 'ok');
    assert.equal(goalStatusTone('merged'), 'ok');
    assert.equal(goalStatusTone('failed'), 'danger');
    assert.equal(goalStatusTone('draft'), 'neutral');
    assert.equal(goalStatusTone('aborted'), 'neutral');
    assert.equal(goalStatusToneClass('running'), 'goal-tone-info');
    for (const status of [
      'draft',
      'running',
      'paused',
      'waiting_human',
      'ready_to_merge',
      'merged',
      'aborted',
      'failed',
    ] as const) {
      assert.equal(goalStatusLabel(status).length > 0, true);
    }
  });

  it('distinguishes active and human-decision states', () => {
    assert.equal(isGoalActive('draft'), true);
    assert.equal(isGoalActive('running'), true);
    assert.equal(isGoalActive('paused'), true);
    assert.equal(isGoalActive('waiting_human'), true);
    assert.equal(isGoalActive('ready_to_merge'), true);
    assert.equal(isGoalActive('merged'), false);
    assert.equal(isGoalActive('aborted'), false);
    assert.equal(isGoalActive('failed'), false);

    assert.equal(needsHumanDecision('waiting_human'), true);
    assert.equal(needsHumanDecision('ready_to_merge'), true);
    assert.equal(needsHumanDecision('running'), false);
  });

  it('exposes only valid actions per status', () => {
    const draft = goalAvailableActions('draft');
    assert.equal(draft.start, true);
    assert.equal(draft.pause, false);
    assert.equal(draft.abort, true);
    assert.equal(draft.appendNote, true);

    const running = goalAvailableActions('running');
    assert.equal(running.pause, true);
    assert.equal(running.resume, false);
    assert.equal(running.merge, false);

    const paused = goalAvailableActions('paused');
    assert.equal(paused.resume, true);
    assert.equal(paused.pause, false);

    const gatePhase = phase({ id: 'gate-1', status: 'waiting_gate' });
    const waiting = goalAvailableActions('waiting_human', [gatePhase]);
    assert.equal(waiting.approveGate, true);
    assert.equal(waiting.waitingGatePhaseId, 'gate-1');
    assert.equal(waiting.merge, false);

    const ready = goalAvailableActions('ready_to_merge');
    assert.equal(ready.merge, true);
    assert.equal(ready.approveGate, false);

    for (const terminal of ['merged', 'aborted', 'failed'] as const) {
      const actions = goalAvailableActions(terminal, [gatePhase]);
      assert.equal(actions.start, false);
      assert.equal(actions.pause, false);
      assert.equal(actions.resume, false);
      assert.equal(actions.abort, false);
      assert.equal(actions.approveGate, false);
      assert.equal(actions.merge, false);
      assert.equal(actions.appendNote, false);
      assert.equal(actions.waitingGatePhaseId, 'gate-1');
    }
  });
});

describe('goal banner / attention hints', () => {
  it('explains waiting_human using the waiting gate phase or pause reason', () => {
    const banner = goalBanner({
      status: 'waiting_human',
      pauseReason: null,
      phases: [phase({ status: 'waiting_gate', title: '人工审核阶段' })],
      criteria: [],
    });
    assert.ok(banner);
    assert.equal(banner?.tone, 'warn');
    assert.match(banner?.detail ?? '', /人工审核阶段/);
    assert.ok(goalAttentionHint({ status: 'waiting_human', pauseReason: null }));
  });

  it('returns overlays for paused / ready_to_merge / failed and null otherwise', () => {
    const paused = goalBanner({ status: 'paused', pauseReason: '等待人工补充资料' });
    assert.equal(paused?.tone, 'warn');
    assert.equal(paused?.detail, '等待人工补充资料');

    const ready = goalBanner({
      status: 'ready_to_merge',
      pauseReason: null,
      criteria: [criterion({ status: 'passed' })],
    });
    assert.equal(ready?.tone, 'ok');
    assert.match(ready?.detail ?? '', /1\/1/);

    const failed = goalBanner({ status: 'failed', pauseReason: null });
    assert.equal(failed?.tone, 'danger');

    assert.equal(goalBanner({ status: 'running', pauseReason: null }), null);
    assert.equal(goalAttentionHint({ status: 'running', pauseReason: null }), null);
  });
});

describe('goal formatters', () => {
  it('formats branch names with empty fallbacks', () => {
    assert.equal(formatGoalBranch(null), '—');
    assert.equal(formatGoalBranch(undefined), '—');
    assert.equal(formatGoalBranch('   '), '—');
    assert.equal(formatGoalBranch('  sa/goal-1  '), 'sa/goal-1');
  });

  it('formats guardrail summary values', () => {
    const text = formatGoalGuardrails({
      maxConcurrentOperators: 2,
      maxDispatches: 30,
      maxDurationMinutes: 240,
      consecutiveFailureLimit: 3,
      maxCostUsd: null,
    });
    assert.match(text, /2/);
    assert.match(text, /30/);
    assert.match(text, /240/);
    assert.match(text, /3/);
  });

  it('formats token counts at k/M boundaries', () => {
    assert.equal(formatGoalTokens(Number.NaN), '0');
    assert.equal(formatGoalTokens(-10), '0');
    assert.equal(formatGoalTokens(0), '0');
    assert.equal(formatGoalTokens(999), '999');
    assert.equal(formatGoalTokens(1000), '1.0k');
    assert.equal(formatGoalTokens(100_500), '101k');
    assert.equal(formatGoalTokens(999_999), '1.0M');
    assert.equal(formatGoalTokens(1_000_000), '1.0M');
    assert.equal(formatGoalTokens(1_500_000), '1.5M');
  });

  it('formats cost values at null/zero/sub-cent boundaries', () => {
    assert.equal(formatGoalCost(null), '—');
    assert.equal(formatGoalCost(undefined), '—');
    assert.equal(formatGoalCost(Number.NaN), '—');
    assert.equal(formatGoalCost(-1), '—');
    assert.equal(formatGoalCost(0), '$0.00');
    assert.equal(formatGoalCost(0.005), '<$0.01');
    assert.equal(formatGoalCost(0.01), '$0.01');
    assert.equal(formatGoalCost(12.346), '$12.35');
  });

  it('formats durations across second/minute/hour/day boundaries', () => {
    assert.equal(formatGoalDurationMs(Number.NaN), '—');
    assert.equal(formatGoalDurationMs(-1000), '0s');
    assert.equal(formatGoalDurationMs(59_999), '59s');
    assert.equal(formatGoalDurationMs(60_000), '1m');
    assert.equal(formatGoalDurationMs(3_599_000), '59m');
    assert.equal(formatGoalDurationMs(3_600_000), '1h');
    assert.equal(formatGoalDurationMs(7_500_000), '2h 5m');
    assert.equal(formatGoalDurationMs(86_400_000), '1d');
    assert.equal(formatGoalDurationMs(90_000_000), '1d 1h');
  });

  it('formats elapsed time and date-time with invalid fallbacks', () => {
    assert.equal(formatGoalElapsed(null), '—');
    assert.equal(formatGoalElapsed('not-a-date'), '—');
    assert.equal(
      formatGoalElapsed('2026-01-01T00:00:00Z', '2026-01-01T02:00:00Z'),
      '2h',
    );
    assert.equal(
      formatGoalElapsed('2026-01-01T00:00:00Z', 'not-a-date'),
      '—',
    );
    assert.equal(formatGoalDateTime(null), '—');
    assert.equal(formatGoalDateTime('bad'), '—');
    assert.match(
      formatGoalDateTime('2026-01-01T12:34:00Z'),
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u,
    );
  });

  it('splits lines and truncates single-line text at boundaries', () => {
    assert.deepEqual(textToLines(' a \n\n b\r\n  c \n'), ['a', 'b', 'c']);
    assert.deepEqual(textToLines('   '), []);
    assert.equal(truncateGoalText('  hello   world  ', 80), 'hello world');
    assert.equal(truncateGoalText('abcdef', 5), 'abcd…');
    assert.equal(truncateGoalText('abcde', 5), 'abcde');
    assert.equal(truncateGoalText('', 5), '');
  });
});

import {
  defaultExpandedPhaseId,
  formatGoalPhaseProgress,
  goalCriterionStatusIcon,
  goalFloatingAction,
  goalHistoryGoals,
  goalTodoStatusIcon,
  goalDraftVersionKey,
  groupCriteriaByPhase,
  shouldAutoExpandDraftGoal,
  summarizeFloatingGoals,
  unassignedGoalTodos,
} from '../src/components/goal/goal-helpers.ts';
import type { GoalSummary } from '../src/api.ts';

describe('phase criteria grouping', () => {
  it('groups criteria by phase seq order and collects unmatched into overall', () => {
    const phases = [
      phase({ id: 'p2', seq: 1, title: '阶段二' }),
      phase({ id: 'p1', seq: 0, title: '阶段一' }),
    ];
    const criteria = [
      criterion({ id: 'c1', phaseId: 'p1', seq: 0, status: 'passed' }),
      criterion({ id: 'c2', phaseId: 'p2', seq: 1, status: 'pending' }),
      criterion({ id: 'c3', phaseId: 'p1', seq: 2, status: 'failed' }),
      criterion({ id: 'c4', phaseId: null, seq: 3 }),
      criterion({ id: 'c5', phaseId: 'missing', seq: 4 }),
    ];
    const grouped = groupCriteriaByPhase(phases, criteria);
    assert.deepEqual(grouped.groups.map((g) => g.phase.id), ['p1', 'p2']);
    assert.deepEqual(grouped.groups[0].criteria.map((c) => c.id), ['c1', 'c3']);
    assert.equal(grouped.groups[0].passedCount, 1);
    assert.equal(grouped.groups[0].totalCount, 2);
    assert.equal(grouped.groups[1].passedCount, 0);
    assert.equal(grouped.groups[1].totalCount, 1);
    assert.deepEqual(grouped.overallCriteria.map((c) => c.id), ['c4', 'c5']);
    assert.deepEqual(groupCriteriaByPhase([], []), {
      groups: [],
      overallCriteria: [],
    });
  });
});

describe('floating goal summary', () => {
  function goalSummary(overrides: Partial<GoalSummary> = {}): GoalSummary {
    return {
      id: 'goal-1',
      projectId: 'proj-1',
      title: '任务',
      status: 'running',
      objective: '',
      baseBranch: 'main',
      integrationBranch: 'sa/goal-1',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      ...overrides,
    };
  }

  it('splits active vs history and counts running/attention goals', () => {
    const summary = summarizeFloatingGoals([
      goalSummary({ id: 'g1', status: 'running' }),
      goalSummary({ id: 'g2', status: 'waiting_human' }),
      goalSummary({ id: 'g3', status: 'ready_to_merge' }),
      goalSummary({ id: 'g4', status: 'draft' }),
      goalSummary({ id: 'g5', status: 'merged' }),
      goalSummary({ id: 'g6', status: 'aborted' }),
      goalSummary({ id: 'g7', status: 'failed' }),
    ]);
    assert.deepEqual(
      summary.activeGoals.map((g) => g.id),
      ['g1', 'g2', 'g3', 'g4'],
    );
    assert.equal(summary.historyCount, 3);
    assert.equal(summary.runningCount, 1);
    assert.equal(summary.attentionCount, 2);
    assert.deepEqual(summarizeFloatingGoals([]), {
      activeGoals: [],
      historyCount: 0,
      runningCount: 0,
      attentionCount: 0,
    });
  });

  it('keeps every non-aborted goal visible, ordered by attention then recency', () => {
    const visible = selectVisibleGoals([
      goalSummary({ id: 'merged', status: 'merged', updatedAt: '2026-01-05T00:00:00Z' }),
      goalSummary({ id: 'draft', status: 'draft', updatedAt: '2026-01-04T00:00:00Z' }),
      goalSummary({ id: 'aborted', status: 'aborted' }),
      goalSummary({ id: 'failed', status: 'failed', updatedAt: '2026-01-06T00:00:00Z' }),
      goalSummary({ id: 'running', status: 'running', updatedAt: '2026-01-01T00:00:00Z' }),
      goalSummary({ id: 'ready', status: 'ready_to_merge', updatedAt: '2026-01-03T00:00:00Z' }),
      goalSummary({ id: 'paused', status: 'paused', updatedAt: '2026-01-02T00:00:00Z' }),
      goalSummary({ id: 'waiting', status: 'waiting_human', updatedAt: '2026-01-02T12:00:00Z' }),
    ]);
    assert.deepEqual(
      visible.map((g) => g.id),
      ['ready', 'waiting', 'running', 'draft', 'paused', 'failed', 'merged'],
    );
    assert.deepEqual(selectVisibleGoals([]), []);
  });
});

describe('history helpers', () => {
  function goalSummary(overrides: Partial<GoalSummary> = {}): GoalSummary {
    return {
      id: 'goal-1',
      projectId: 'proj-1',
      title: '任务',
      status: 'merged',
      objective: '',
      baseBranch: 'main',
      integrationBranch: 'sa/goal-1',
      createdAt: '2026-01-01T00:00:00',
      updatedAt: '2026-01-01T02:00:00',
      completedAt: '2026-01-01T02:00:00',
      ...overrides,
    };
  }

  function usageSummary(overrides: Partial<GoalUsageSummary> = {}): GoalUsageSummary {
    return {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: null,
      dispatchCount: 0,
      runnerSessionCount: 0,
      operatorSessionCount: 0,
      ...overrides,
    };
  }

  it('formats local short dates and rejects invalid input', () => {
    assert.equal(formatGoalShortDate('2026-03-05T12:00:00'), '03-05');
    assert.equal(formatGoalShortDate('2026-12-31T12:00:00'), '12-31');
    assert.equal(formatGoalShortDate('not-a-date'), null);
    assert.equal(formatGoalShortDate(null), null);
    assert.equal(formatGoalShortDate(undefined), null);
  });

  it('builds history row metadata from valid summary fields only', () => {
    const meta = buildHistoryRowMeta(goalSummary());
    assert.deepEqual(meta, {
      date: '01-01',
      elapsed: '2h',
      branch: 'sa/goal-1',
    });

    const sparse = buildHistoryRowMeta(
      goalSummary({
        createdAt: 'not-a-date',
        updatedAt: 'not-a-date',
        completedAt: null,
        integrationBranch: '   ',
      }),
    );
    assert.deepEqual(sparse, {
      date: null,
      elapsed: null,
      branch: null,
    });
  });

  it('hides zero tokens and empty detail metrics', () => {
    const metrics = buildHistoryDetailMetrics({
      createdAt: '2026-01-01T00:00:00',
      updatedAt: '2026-01-01T02:00:00',
      completedAt: '2026-01-01T02:00:00',
      integrationBranch: '  ',
      phases: [],
      criteria: [],
      usageSummary: usageSummary(),
    });
    assert.deepEqual(metrics, {
      date: '01-01',
      elapsed: '2h',
      phases: null,
      criteria: null,
      tokens: null,
      branch: null,
    });
  });

  it('shows positive tokens, phase/criteria progress, and branch in detail metrics', () => {
    const metrics = buildHistoryDetailMetrics({
      createdAt: '2026-01-01T00:00:00',
      updatedAt: '2026-01-01T02:00:00',
      completedAt: '2026-01-01T02:00:00',
      integrationBranch: 'sa/history-branch',
      phases: [
        phase({ id: 'p1', status: 'done' }),
        phase({ id: 'p2', status: 'pending' }),
      ],
      criteria: [
        criterion({ id: 'c1', required: true, status: 'passed' }),
        criterion({ id: 'c2', required: true, status: 'pending' }),
        criterion({ id: 'c3', required: false, status: 'failed' }),
      ],
      usageSummary: usageSummary({
        totalInputTokens: 1200,
        totalOutputTokens: 300,
      }),
    });
    assert.deepEqual(metrics, {
      date: '01-01',
      elapsed: '2h',
      phases: { completed: 1, total: 2 },
      criteria: { passed: 1, total: 2 },
      tokens: 1500,
      branch: 'sa/history-branch',
    });
  });

  it('omits invalid elapsed time in detail metrics', () => {
    const metrics = buildHistoryDetailMetrics({
      createdAt: 'not-a-date',
      updatedAt: '2026-01-01T02:00:00',
      completedAt: '2026-01-01T02:00:00',
      integrationBranch: 'sa/goal-1',
      phases: [phase({ id: 'p1', status: 'done' })],
      criteria: [criterion({ id: 'c1', required: true, status: 'passed' })],
      usageSummary: usageSummary({ totalInputTokens: 900 }),
    });
    assert.equal(metrics.elapsed, null);
    assert.equal(metrics.date, '01-01');
    assert.equal(metrics.tokens, 900);
  });
});

describe('draft goal auto expand', () => {
  const draft = (id: string, updatedAt: string) => ({
    id,
    status: 'draft' as const,
    updatedAt,
  });

  it('derives a revision key only for drafts', () => {
    assert.equal(goalDraftVersionKey(draft('g1', 'T1')), 'g1@T1');
    assert.equal(goalDraftVersionKey({ id: 'g2', status: 'running', updatedAt: 'T1' }), null);
    assert.equal(goalDraftVersionKey({ id: 'g3', status: 'merged', updatedAt: 'T1' }), null);
    assert.equal(goalDraftVersionKey({ id: 'g4', status: 'draft', updatedAt: null }), 'g4@');
    assert.equal(goalDraftVersionKey(null), null);
    assert.equal(goalDraftVersionKey(undefined), null);
  });

  it('auto-expands the first time a draft is seen', () => {
    const key = goalDraftVersionKey(draft('g1', 'T1'));
    assert.equal(
      shouldAutoExpandDraftGoal({
        draftVersionKey: key,
        seenVersionKey: null,
        dismissedVersionKey: null,
      }),
      true,
    );
  });

  it('does not re-expand a draft revision that already triggered once', () => {
    const key = goalDraftVersionKey(draft('g1', 'T1'));
    assert.equal(
      shouldAutoExpandDraftGoal({
        draftVersionKey: key,
        seenVersionKey: key,
        dismissedVersionKey: null,
      }),
      false,
    );
  });

  it('stays collapsed after the user collapses that revision', () => {
    const key = goalDraftVersionKey(draft('g1', 'T1'));
    assert.equal(
      shouldAutoExpandDraftGoal({
        draftVersionKey: key,
        seenVersionKey: null,
        dismissedVersionKey: key,
      }),
      false,
    );
  });

  it('re-expands when the draft is revised (updatedAt moves)', () => {
    const before = goalDraftVersionKey(draft('g1', 'T1'));
    const after = goalDraftVersionKey(draft('g1', 'T2'));
    assert.notEqual(before, after);
    assert.equal(
      shouldAutoExpandDraftGoal({
        draftVersionKey: after,
        seenVersionKey: before,
        dismissedVersionKey: before,
      }),
      true,
    );
  });

  it('never auto-expands non-draft goals', () => {
    for (const status of ['running', 'paused', 'waiting_human', 'ready_to_merge', 'merged'] as const) {
      const key = goalDraftVersionKey({ id: 'g9', status, updatedAt: 'T1' });
      assert.equal(key, null);
      assert.equal(
        shouldAutoExpandDraftGoal({
          draftVersionKey: key,
          seenVersionKey: null,
          dismissedVersionKey: null,
        }),
        false,
      );
    }
  });
});


describe('floating HUD helpers', () => {
  function goalSummary(overrides: Partial<GoalSummary> = {}): GoalSummary {
    return {
      id: 'goal-1',
      projectId: 'proj-1',
      title: '任务',
      status: 'running',
      objective: '',
      baseBranch: 'main',
      integrationBranch: 'sa/goal-1',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      ...overrides,
    };
  }

  it('filters terminal history goals in input order', () => {
    const list = [
      goalSummary({ id: 'g1', status: 'running' }),
      goalSummary({ id: 'g2', status: 'merged' }),
      goalSummary({ id: 'g3', status: 'failed' }),
      goalSummary({ id: 'g4', status: 'aborted' }),
      goalSummary({ id: 'g5', status: 'draft' }),
    ];
    assert.deepEqual(
      goalHistoryGoals(list).map((goal) => goal.id),
      ['g2', 'g3', 'g4'],
    );
    assert.deepEqual(goalHistoryGoals([]), []);
  });

  it('formats compact phase progress for the collapsed pill', () => {
    assert.equal(formatGoalPhaseProgress([]), null);
    assert.equal(
      formatGoalPhaseProgress([
        phase({ status: 'done' }),
        phase({ status: 'running' }),
        phase({ status: 'pending' }),
      ]),
      '阶段 2/3',
    );
    assert.equal(
      formatGoalPhaseProgress([
        phase({ status: 'done' }),
        phase({ status: 'skipped' }),
      ]),
      '阶段 2/2',
    );
  });

  it('chooses the default expanded phase', () => {
    assert.equal(defaultExpandedPhaseId([]), null);
    assert.equal(
      defaultExpandedPhaseId([
        phase({ id: 'p1', seq: 0, status: 'done' }),
        phase({ id: 'p2', seq: 1, status: 'waiting_gate' }),
        phase({ id: 'p3', seq: 2, status: 'pending' }),
      ]),
      'p2',
    );
    assert.equal(
      defaultExpandedPhaseId([
        phase({ id: 'p1', seq: 0, status: 'done' }),
        phase({ id: 'p2', seq: 1, status: 'pending' }),
      ]),
      'p2',
    );
    assert.equal(
      defaultExpandedPhaseId([
        phase({ id: 'p2', seq: 1, status: 'running' }),
        phase({ id: 'p1', seq: 0, status: 'pending' }),
      ]),
      'p2',
    );
    assert.equal(
      defaultExpandedPhaseId([
        phase({ id: 'p1', seq: 0, status: 'done' }),
        phase({ id: 'p2', seq: 1, status: 'skipped' }),
      ]),
      null,
    );
  });

  it('maps todo and criterion statuses to compact icons', () => {
    assert.equal(goalTodoStatusIcon('done'), '✓');
    assert.equal(goalTodoStatusIcon('skipped'), '✓');
    assert.equal(goalTodoStatusIcon('in_progress'), '●');
    assert.equal(goalTodoStatusIcon('pending'), '○');
    assert.equal(goalTodoStatusIcon('blocked'), '✕');
    assert.equal(goalCriterionStatusIcon('passed'), '✓');
    assert.equal(goalCriterionStatusIcon('failed'), '✕');
    assert.equal(goalCriterionStatusIcon('pending'), '○');
  });

  it('collects unassigned todos ordered by seq', () => {
    const phases = [phase({ id: 'p1' }), phase({ id: 'p2' })];
    const todos = [
      todo({ id: 't4', seq: 3, phaseId: 'p1' }),
      todo({ id: 't2', seq: 1, phaseId: 'missing' }),
      todo({ id: 't1', seq: 0 }),
      todo({ id: 't3', seq: 2, phaseId: 'p2' }),
    ];
    assert.deepEqual(
      unassignedGoalTodos(todos, phases).map((item) => item.id),
      ['t1', 't2'],
    );
  });

  it('exposes stop/continue only for running/paused goals', () => {
    assert.equal(goalFloatingAction('running')?.action, 'pause');
    assert.equal(goalFloatingAction('paused')?.action, 'resume');
    for (const status of [
      'draft',
      'waiting_human',
      'ready_to_merge',
      'merged',
      'aborted',
      'failed',
    ] as const) {
      assert.equal(goalFloatingAction(status), null);
    }
  });
});

describe('goalPrimaryControlAction / goalCanAbort', () => {
  const anyDetail = (phases: GoalPhase[]): Pick<GoalDetail, 'phases'> => ({ phases });

  it('maps every status to its primary control action', () => {
    assert.deepEqual(goalPrimaryControlAction('draft'), {
      action: 'start',
      label: '启动',
    });
    assert.deepEqual(goalPrimaryControlAction('running'), {
      action: 'pause',
      label: '停止',
    });
    assert.deepEqual(goalPrimaryControlAction('paused'), {
      action: 'resume',
      label: '继续',
    });
    assert.deepEqual(goalPrimaryControlAction('failed'), {
      action: 'resume',
      label: '继续',
    });
    assert.deepEqual(goalPrimaryControlAction('ready_to_merge'), {
      action: 'merge',
      label: '合入工作分支',
    });
    // An explicit base branch names the real merge target.
    assert.deepEqual(goalPrimaryControlAction('ready_to_merge', 'dev'), {
      action: 'merge',
      label: '合入 dev',
    });
    assert.deepEqual(
      goalPrimaryControlAction('ready_to_merge', { phases: [], baseBranch: 'release' }),
      { action: 'merge', label: '合入 release' },
    );
    assert.equal(goalPrimaryControlAction('merged'), null);
    assert.equal(goalPrimaryControlAction('aborted'), null);
  });

  it('prefers approve_gate for waiting_human only when a phase waits at a gate', () => {
    assert.deepEqual(
      goalPrimaryControlAction(
        'waiting_human',
        anyDetail([
          phase({ id: 'p1', seq: 0, status: 'done' }),
          phase({ id: 'p2', seq: 1, status: 'waiting_gate' }),
        ]),
      ),
      { action: 'approve_gate', label: '通过门禁' },
    );
    assert.deepEqual(
      goalPrimaryControlAction(
        'waiting_human',
        anyDetail([phase({ id: 'p1', seq: 0, status: 'running' })]),
      ),
      { action: 'resume', label: '继续' },
    );
    // No detail loaded yet -> no phase can be waiting, fall back to resume.
    assert.deepEqual(goalPrimaryControlAction('waiting_human', null), {
      action: 'resume',
      label: '继续',
    });
    assert.deepEqual(goalPrimaryControlAction('waiting_human'), {
      action: 'resume',
      label: '继续',
    });
  });

  it('keeps abort available until a goal reaches a terminal state', () => {
    for (const status of [
      'draft',
      'running',
      'paused',
      'waiting_human',
      'ready_to_merge',
      'failed',
    ] as const) {
      assert.equal(goalCanAbort(status), true, status);
    }
    for (const status of ['merged', 'aborted'] as const) {
      assert.equal(goalCanAbort(status), false, status);
    }
  });

  it('hides the report entry only while the goal is still a draft', () => {
    assert.equal(goalHasReport('draft'), false);
    for (const status of [
      'running',
      'paused',
      'waiting_human',
      'ready_to_merge',
      'merged',
      'aborted',
      'failed',
    ] as const) {
      assert.equal(goalHasReport(status), true, status);
    }
  });
});

describe('goal HUD live-activity summary', () => {
  const nowMs = Date.parse('2026-03-01T12:00:00.000Z');
  const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();

  it('reports no activity when nothing is timetabled', () => {
    const summary = computeGoalActivitySummary({ nowMs });
    assert.deepEqual(summary, {
      lastActivityAt: null,
      lastActivityMs: null,
      isStale: false,
      liveOperators: [],
      runningOperatorCount: 0,
      overflowCount: 0,
    });
  });

  it('keeps the freshest instant across the goal row, events and Operators', () => {
    const summary = computeGoalActivitySummary({
      goalUpdatedAt: isoAgo(10 * 60 * 1000),
      events: [{ createdAt: isoAgo(60 * 1000) } as GoalEvent],
      operators: [{ id: 'op-1', title: 'Runner', status: 'running', updatedAt: isoAgo(20 * 1000) }],
      nowMs,
    });
    assert.equal(summary.lastActivityAt, isoAgo(20 * 1000));
    assert.equal(summary.lastActivityMs, nowMs - 20 * 1000);
    assert.equal(summary.isStale, false);
  });

  it('only counts running Operators and prefers liveProgress over updatedAt', () => {
    const summary = computeGoalActivitySummary({
      goalUpdatedAt: isoAgo(30 * 60 * 1000),
      operators: [
        { id: 'op-done', title: 'Done', status: 'completed', updatedAt: isoAgo(1000) },
        {
          id: 'op-live',
          title: 'Live',
          status: 'running',
          updatedAt: isoAgo(45 * 1000),
          liveProgress: { lastActivityAt: isoAgo(5 * 1000) },
        },
      ],
      nowMs,
    });
    assert.equal(summary.runningOperatorCount, 1);
    assert.deepEqual(summary.liveOperators, [
      { id: 'op-live', title: 'Live', lastActivityAt: isoAgo(5 * 1000) },
    ]);
    assert.equal(summary.overflowCount, 0);
    assert.equal(summary.lastActivityAt, isoAgo(5 * 1000));
  });

  it('lists the freshest Operators inline and collapses the rest into overflowCount', () => {
    const summary = computeGoalActivitySummary({
      operators: [
        { id: 'op-old', title: 'Old', status: 'running', updatedAt: isoAgo(90 * 1000) },
        { id: 'op-new', title: 'New', status: 'running', updatedAt: isoAgo(3 * 1000) },
        { id: 'op-mid', title: 'Mid', status: 'running', updatedAt: isoAgo(20 * 1000) },
      ],
      nowMs,
    });
    assert.deepEqual(
      summary.liveOperators.map((op) => op.id),
      ['op-new', 'op-mid'],
    );
    assert.equal(summary.runningOperatorCount, 3);
    assert.equal(summary.overflowCount, 1);
  });

  it('flags staleness only past GOAL_ACTIVITY_STALE_MS', () => {
    const onEdge = computeGoalActivitySummary({ goalUpdatedAt: isoAgo(GOAL_ACTIVITY_STALE_MS), nowMs });
    assert.equal(onEdge.isStale, false);
    const past = computeGoalActivitySummary({
      goalUpdatedAt: isoAgo(GOAL_ACTIVITY_STALE_MS + 1),
      nowMs,
    });
    assert.equal(past.isStale, true);
  });
});

describe('goal activity pulse label', () => {
  it('falls back to a neutral label without any activity', () => {
    assert.deepEqual(formatGoalActivityPulse(null, 1000), {
      tone: 'neutral',
      text: '暂无活动',
    });
    assert.deepEqual(formatGoalActivityPulse(Number.NaN, 1000), {
      tone: 'neutral',
      text: '暂无活动',
    });
  });

  it('renders seconds, minutes and silence buckets', () => {
    const now = 1_000_000;
    assert.deepEqual(formatGoalActivityPulse(now - 1200, now), {
      tone: 'ok',
      text: '刚刚活跃',
    });
    assert.deepEqual(formatGoalActivityPulse(now - 12_000, now), {
      tone: 'ok',
      text: '12s 前活跃',
    });
    assert.deepEqual(formatGoalActivityPulse(now - 90_000, now), {
      tone: 'ok',
      text: '1m 前活跃',
    });
    assert.deepEqual(
      formatGoalActivityPulse(now - GOAL_ACTIVITY_STALE_MS - 60_000, now),
      { tone: 'warn', text: '已静默 3m' },
    );
  });

  it('clamps future timestamps to "just now"', () => {
    const now = 1_000_000;
    assert.deepEqual(formatGoalActivityPulse(now + 5000, now), {
      tone: 'ok',
      text: '刚刚活跃',
    });
  });
});

describe('goal recent transitions', () => {
  const makeEvent = (seq: number, overrides: Partial<GoalEvent> = {}): GoalEvent => ({
    id: `ev-${seq}`,
    goalId: 'goal-1',
    seq,
    kind: 'phase_changed',
    actor: 'runner',
    summary: `transition ${seq}`,
    createdAt: '2026-03-01T12:00:00.000Z',
    ...overrides,
  });

  it('returns newest first and honours the limit', () => {
    const items = formatGoalRecentTransitions(
      [makeEvent(1), makeEvent(3), makeEvent(2)],
      2,
    );
    assert.deepEqual(items.map((item) => item.id), ['ev-3', 'ev-2']);
    assert.equal(items[0].kindLabel, '阶段变更');
    assert.equal(items[0].tone, 'info');
    assert.equal(items[0].summary, 'transition 3');
    assert.match(items[0].timeLabel, /^\d{2}:\d{2}$/);
  });

  it('degrades gracefully for empty, zero-limit and malformed input', () => {
    assert.deepEqual(formatGoalRecentTransitions(null), []);
    assert.deepEqual(formatGoalRecentTransitions([makeEvent(1)], 0), []);
    const [bad] = formatGoalRecentTransitions([makeEvent(1, { createdAt: 'not-a-date' })]);
    assert.equal(bad.timeLabel, '—');
  });

  it('maps kind tone/label and truncates long summaries', () => {
    const [aborted, merged] = formatGoalRecentTransitions([
      makeEvent(1, { kind: 'merged', summary: 'ok' }),
      makeEvent(2, {
        kind: 'aborted',
        summary: 'x'.repeat(200),
      }),
    ]);
    assert.equal(merged.kindLabel, '已合入');
    assert.equal(merged.tone, 'ok');
    assert.equal(aborted.kindLabel, '已中止');
    assert.equal(aborted.tone, 'danger');
    assert.ok(aborted.summary.length < 200, 'summary should be truncated');
  });
});

describe('resolveGoalAlertBanner', () => {
  it('raises a danger alert when the Runner session failed', () => {
    const alert = resolveGoalAlertBanner(
      { status: 'waiting_human', pauseReason: 'Goal Runner 异常终止（crash）：boom' },
      {
        runnerStatus: 'failed',
        runnerError: 'boom',
        pauseReason: 'Goal Runner 异常终止（crash）：boom',
      },
    );
    assert.deepEqual(alert, {
      tone: 'danger',
      titleKey: 'Runner 异常',
      body: 'boom',
    });
  });

  it('falls back to pauseReason for waiting_human goals without a Runner error', () => {
    const alert = resolveGoalAlertBanner(
      { status: 'waiting_human', pauseReason: null },
      {
        runnerStatus: null,
        runnerError: null,
        pauseReason: '等待门禁确认：阶段二',
      },
    );
    assert.equal(alert?.tone, 'warn');
    assert.equal(alert?.titleKey, '需人工介入');
    assert.equal(alert?.body, '等待门禁确认：阶段二');
  });

  it('stays silent for a user-initiated pause', () => {
    assert.equal(
      resolveGoalAlertBanner(
        { status: 'paused', pauseReason: 'user_paused' },
        { runnerStatus: null, runnerError: null, pauseReason: 'user_paused' },
      ),
      null,
    );
  });

  it('stays silent while the goal runs normally', () => {
    assert.equal(
      resolveGoalAlertBanner(
        { status: 'running', pauseReason: null },
        { runnerStatus: 'running', runnerError: null, pauseReason: null },
      ),
      null,
    );
  });
});

describe('goal active elapsed clock', () => {
  const nowMs = Date.parse('2026-03-01T12:00:00.000Z');
  const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();
  const HOUR = 3_600_000;
  const MINUTE = 60_000;

  it('counts the open running segment and keeps growing with now', () => {
    const goal = {
      status: 'running' as const,
      activeElapsedMs: MINUTE,
      activeStartedAt: isoAgo(30 * MINUTE),
    };
    assert.equal(goalActiveElapsedMs(goal, nowMs), 31 * MINUTE);
    assert.equal(goalActiveElapsedMs(goal, nowMs + MINUTE), 32 * MINUTE);
    assert.equal(formatGoalElapsed(goal, nowMs), '31m');
  });

  it('freezes while paused / waiting_human instead of racing the wall clock', () => {
    for (const status of ['paused', 'waiting_human'] as const) {
      const goal = {
        status,
        activeElapsedMs: 2 * HOUR,
        activeStartedAt: isoAgo(HOUR),
      };
      assert.equal(goalActiveElapsedMs(goal, nowMs), 2 * HOUR, status);
      assert.equal(goalActiveElapsedMs(goal, nowMs + 5 * HOUR), 2 * HOUR, status);
      assert.equal(formatGoalElapsed(goal, nowMs), '2h', status);
    }
  });

  it('never inflates the clock for a future / unparseable activeStartedAt', () => {
    const skewed = {
      status: 'running' as const,
      activeElapsedMs: 90 * MINUTE,
      activeStartedAt: new Date(nowMs + HOUR).toISOString(),
    };
    assert.equal(goalActiveElapsedMs(skewed, nowMs), 90 * MINUTE);
    const corrupt = {
      status: 'running' as const,
      activeElapsedMs: 90 * MINUTE,
      activeStartedAt: 'not-a-date',
    };
    assert.equal(goalActiveElapsedMs(corrupt, nowMs), 90 * MINUTE);
  });

  it('falls back to wall clock for legacy rows without active fields', () => {
    assert.equal(
      goalActiveElapsedMs({ status: 'running', createdAt: isoAgo(2 * HOUR) }, nowMs),
      2 * HOUR,
    );
    // A parked legacy row stops at its last update instead of counting idle time.
    assert.equal(
      goalActiveElapsedMs(
        { status: 'paused', createdAt: isoAgo(5 * HOUR), updatedAt: isoAgo(HOUR) },
        nowMs,
      ),
      4 * HOUR,
    );
    assert.equal(
      formatGoalElapsed(
        {
          status: 'merged',
          createdAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T02:00:00Z',
        },
        nowMs,
      ),
      '2h',
    );
    assert.equal(goalActiveElapsedMs({ status: 'running', createdAt: 'nope' }, nowMs), null);
    assert.equal(formatGoalElapsed({ createdAt: null }, nowMs), '—');
    assert.equal(goalActiveElapsedMs(null, nowMs), null);
  });

  it('keeps the legacy (startIso, endIso) call shape working', () => {
    assert.equal(formatGoalElapsed(null), '—');
    assert.equal(formatGoalElapsed('not-a-date'), '—');
    assert.equal(
      formatGoalElapsed('2026-01-01T00:00:00Z', '2026-01-01T02:00:00Z'),
      '2h',
    );
    assert.equal(formatGoalElapsed('2026-01-01T00:00:00Z', 'not-a-date'), '—');
  });

  it('renders active elapsed against the duration guardrail', () => {
    assert.equal(
      formatGoalActiveBudget(
        {
          status: 'running',
          activeElapsedMs: 72 * MINUTE,
          activeStartedAt: null,
          guardrails: { maxDurationMinutes: 720 },
        },
        nowMs,
      ),
      '活跃 1h 12m / 12h',
    );
    // Missing guardrails fall back to the 12h protocol default.
    assert.equal(
      formatGoalActiveBudget({ status: 'running', createdAt: isoAgo(MINUTE) }, nowMs),
      '活跃 1m / 12h',
    );
    assert.equal(formatGoalActiveBudget(null, nowMs), null);
  });
});

describe('goal extend / takeover controls', () => {
  it('labels the new control actions', () => {
    assert.equal(goalControlActionLabel('extend_duration'), '延长 +6h');
    assert.equal(goalControlActionLabel('takeover'), 'Commander 接手');
    assert.equal(goalControlActionLabel('resume'), '继续');
  });

  it('extends by 6h and wakes a parked goal by default', () => {
    assert.deepEqual(goalExtendDurationParams(), { extraMinutes: 360, wakeup: true });
    assert.deepEqual(goalExtendDurationParams({ wakeup: false }), {
      extraMinutes: 360,
      wakeup: false,
    });
  });

  it('offers extend for running / paused / waiting_human only', () => {
    for (const status of ['running', 'paused', 'waiting_human'] as const) {
      assert.equal(canExtendGoalDuration(status), true, status);
    }
    for (const status of ['draft', 'ready_to_merge', 'merged', 'aborted', 'failed'] as const) {
      assert.equal(canExtendGoalDuration(status), false, status);
    }
  });

  it('offers takeover until the Commander already drives the goal', () => {
    for (const status of ['running', 'paused', 'waiting_human', 'ready_to_merge'] as const) {
      assert.equal(canCommanderTakeover({ status, pauseReason: null }), true, status);
    }
    for (const status of ['draft', 'merged', 'aborted', 'failed'] as const) {
      assert.equal(canCommanderTakeover({ status, pauseReason: null }), false, status);
    }
    assert.equal(
      canCommanderTakeover({ status: 'paused', pauseReason: 'commander_takeover' }),
      false,
    );
    assert.equal(canCommanderTakeover(null), false);
  });

  it('exposes hand-back only while the Commander drives the goal', () => {
    assert.equal(canHandBackToAuto({ pauseReason: 'commander_takeover' }), true);
    assert.equal(canHandBackToAuto({ pauseReason: 'user_paused' }), false);
    assert.equal(canHandBackToAuto(null), false);
  });

  it('labels guardrail_extended / commander_takeover events in Chinese', () => {
    assert.equal(goalEventKindLabel('guardrail_extended'), '已延长时长');
    assert.equal(goalEventKindLabel('commander_takeover'), 'Commander 已接手');
    assert.equal(goalEventKindTone('guardrail_extended'), 'info');
    assert.equal(goalEventKindTone('commander_takeover'), 'warn');

    // Newest first: the takeover (seq 2) comes before the extension (seq 1).
    const [takeover, extended] = formatGoalRecentTransitions([
      {
        id: 'ev-1',
        goalId: 'goal-1',
        seq: 1,
        kind: 'guardrail_extended',
        actor: 'commander',
        summary: '+360 分钟',
        createdAt: '2026-03-01T12:00:00.000Z',
      },
      {
        id: 'ev-2',
        goalId: 'goal-1',
        seq: 2,
        kind: 'commander_takeover',
        actor: 'commander',
        summary: 'Commander 接手',
        createdAt: '2026-03-01T12:01:00.000Z',
      },
    ]);
    assert.equal(extended.kindLabel, '已延长时长');
    assert.equal(takeover.kindLabel, 'Commander 已接手');
  });

  it('shows the takeover pause reason as a Commander badge, not a raw key', () => {
    assert.equal(isCommanderTakeover({ pauseReason: 'commander_takeover' }), true);
    assert.equal(isCommanderTakeover({ pauseReason: ' user_paused ' }), false);
    assert.equal(isCommanderTakeover(null), false);

    assert.equal(goalPauseReasonLabel('commander_takeover'), 'Commander 已接手');
    assert.equal(goalPauseReasonLabel('user_paused'), 'user_paused');
    assert.equal(goalPauseReasonLabel(null), '');

    assert.deepEqual(
      goalActivitySummary({ status: 'paused', pauseReason: 'commander_takeover' }),
      { tone: 'info', text: 'Commander 已接手' },
    );
    assert.equal(
      goalBanner({ status: 'paused', pauseReason: 'commander_takeover' })?.title,
      'Commander 已接手',
    );
    // A takeover is intentional: the HUD must not nag with an intervention alert.
    assert.equal(
      resolveGoalAlertBanner(
        { status: 'waiting_human', pauseReason: 'commander_takeover' },
        { runnerStatus: null, runnerError: null, pauseReason: 'commander_takeover' },
      ),
      null,
    );
  });
});
