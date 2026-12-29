import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalDetail, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../src/api.ts';
import {
  goalChatComposerHint,
  isGoalChatResumable,
} from '../src/components/goal/goal-helpers.ts';
import { setLang } from '../src/i18n/index.ts';

// Components import their stylesheet for Vite; stub `.css` so Node can load them.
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

const { GoalChatHeader } = await import('../src/components/goal/GoalChatHeader.tsx');
const { hasOpenNestedGoalOverlay } = await import('../src/components/goal/GoalReportModal.tsx');

setLang('zh');

const sampleGoal: GoalSummary = {
  id: 'goal-1',
  title: 'Wave 2 Direct Chat',
  status: 'paused',
  objective: 'Verify runner switcher and direct chat',
  baseBranch: 'dev',
  integrationBranch: 'sa/goal-1',
  pauseReason: null,
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T01:00:00.000Z',
  completedAt: null,
  runnerHarnessId: 'codex-local',
  runnerModelId: 'gpt-5-codex',
};

const sampleDetail: GoalDetail = {
  ...sampleGoal,
  projectId: 'proj-1',
  guardrails: {
    maxConcurrentOperators: 3,
    maxDispatches: 20,
    maxDurationMinutes: 720,
    consecutiveFailureLimit: 3,
  },
  phases: [],
  todos: [],
  criteria: [],
  references: [],
  runnerStatus: 'idle',
  runnerError: null,
  runnerSessionId: 'sess-runner-1',
};

describe('Goal direct-chat composer guidance', () => {
  it('maps every GoalStatus to the expected hint and resumable flag', () => {
    setLang('zh');
    const resumable: GoalStatus[] = ['paused', 'waiting_human', 'failed'];
    for (const status of resumable) {
      assert.equal(isGoalChatResumable(status), true, status);
      assert.equal(goalChatComposerHint(status), '直聊 Goal Runner（保持当前状态）', status);
    }

    assert.equal(isGoalChatResumable('ready_to_merge'), false);
    assert.equal(
      goalChatComposerHint('ready_to_merge'),
      '直聊 Goal Runner（保持待合并状态）',
    );

    const retro: GoalStatus[] = ['draft', 'merged', 'aborted'];
    for (const status of retro) {
      assert.equal(isGoalChatResumable(status), false, status);
      assert.equal(
        goalChatComposerHint(status),
        '直聊 Goal Runner（讨论 / 复盘，不改变目标状态）',
        status,
      );
    }

    assert.equal(isGoalChatResumable('running'), false);
    assert.equal(goalChatComposerHint('running'), null);
  });

  it('removes misleading note-only copy from App.tsx and updates Goal via updateGoal only', () => {
    const appPath = path.resolve(import.meta.dirname, '../src/App.tsx');
    const src = fs.readFileSync(appPath, 'utf8');
    assert.equal(
      src.includes('发送说明将仅记录为目标备注，不会改变当前状态'),
      false,
      'Misleading note-only toast/hint must be removed from App.tsx',
    );
    const fnStart = src.indexOf('const handleSelectGoalRunnerEngine =');
    assert.ok(fnStart >= 0, 'handleSelectGoalRunnerEngine must exist');
    const fnSlice = src.slice(fnStart, fnStart + 1200);
    assert.ok(fnSlice.includes('api.updateGoal('), 'must call api.updateGoal');
    assert.equal(
      fnSlice.includes('setCommanderDefaultHarnessId'),
      false,
      'must not modify global Commander default harness',
    );
    assert.equal(
      fnSlice.includes('setCommanderDefaultModelId'),
      false,
      'must not modify global Commander default model',
    );
  });
});

describe('GoalChatHeader Runner model switcher', () => {
  it('renders CommanderEngineSwitcher bound to the Goal runner model and uses fallback default', () => {
    setLang('zh');
    const harnesses = [
      {
        id: 'codex-local',
        name: 'Codex',
        adapterId: 'codex',
        nodeId: 'local',
        mode: 'cli' as const,
        enabled: true,
        availability: 'available' as const,
        models: [
          { id: 'gpt-5-codex', name: 'GPT-5 Codex', enabled: true },
          { id: 'gpt-5-mini', name: 'GPT-5 Mini', enabled: true },
        ],
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(GoalChatHeader, {
        goal: sampleGoal,
        detail: sampleDetail,
        goals: [sampleGoal],
        runnerHarnesses: harnesses,
        runnerAllowedRoutes: [{ harnessId: 'codex-local', modelId: 'gpt-5-codex' }],
        defaultRunnerHarnessId: 'codex-local',
        defaultRunnerModelId: 'gpt-5-mini',
        onSelectRunnerEngine: () => {},
        onManageRunnerPool: () => {},
        onBackToCommander: () => {},
        onSelectGoal: () => {},
        onGoalAction: () => {},
        onOpenPlan: () => {},
        onOpenReport: () => {},
      }),
    );
    assert.ok(html.includes('gch-runner-switcher'), 'switcher wrapper should be mounted');
    assert.ok(html.includes('Runner'), 'compact Runner prefix should be rendered');
    assert.ok(html.includes('GPT-5 Codex'), 'should display goal runnerModelId instead of default');
  });
});

describe('Nested Goal modal Escape guard', () => {
  it('returns true when a nested .gsv2-overlay is mounted and false otherwise', () => {
    assert.equal(hasOpenNestedGoalOverlay(null), false);
    assert.equal(
      hasOpenNestedGoalOverlay({ querySelector: () => null }),
      false,
    );
    assert.equal(
      hasOpenNestedGoalOverlay({
        querySelector: (selector: string) =>
          selector === '.gsv2-overlay' ? ({} as Element) : null,
      }),
      true,
    );
  });
});
