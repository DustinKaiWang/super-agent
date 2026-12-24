import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DISABLE_BACKGROUND_TASKS_ENV,
  REASONING_EFFORT_ENV_KEY,
  applyEngineEnvGuards,
  applyReasoningEffortEnv,
  normalizeBackgroundToolInput,
  withBackgroundTasksDisabled,
} from '../src/engine-guards.ts';

test('applyEngineEnvGuards 默认注入 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1', () => {
  const env = applyEngineEnvGuards({}, true);
  assert.equal(env[DISABLE_BACKGROUND_TASKS_ENV], '1');

  // Force-on even if the host explicitly enabled background tasks: this harness
  // cannot consume task notifications in stream-json input mode.
  const forced = applyEngineEnvGuards({ [DISABLE_BACKGROUND_TASKS_ENV]: '0' }, false);
  assert.equal(forced[DISABLE_BACKGROUND_TASKS_ENV], '1');
});

test('applyEngineEnvGuards 在 Linux root 场景保留 IS_SANDBOX=1', () => {
  const preserved = applyEngineEnvGuards({ IS_SANDBOX: '1' }, true);
  assert.equal(preserved.IS_SANDBOX, '1');
  assert.equal(preserved[DISABLE_BACKGROUND_TASKS_ENV], '1');

  const injected = applyEngineEnvGuards({}, true);
  assert.equal(injected.IS_SANDBOX, '1');

  // Non-root must not gain a sandbox flag it did not ask for.
  const nonRoot = applyEngineEnvGuards({}, false);
  assert.equal(nonRoot.IS_SANDBOX, undefined);
});

test('normalizeBackgroundToolInput 将 run_in_background:true 降级为前台同步', () => {
  const bash = normalizeBackgroundToolInput('Bash', {
    command: 'sleep 30',
    run_in_background: true,
  });
  assert.equal(bash.run_in_background, false);
  assert.equal(bash.command, 'sleep 30');

  for (const tool of ['Task', 'Agent']) {
    const input = { description: 'x', prompt: 'y', run_in_background: true };
    const out = normalizeBackgroundToolInput(tool, input);
    assert.equal(out.run_in_background, false);
    assert.equal(out.description, 'x');
    assert.equal(out.prompt, 'y');
    // Original input object must not be mutated.
    assert.equal(input.run_in_background, true);
  }
});

test('normalizeBackgroundToolInput 不影响正常工具参数', () => {
  const foreground = { command: 'echo hi', run_in_background: false };
  assert.equal(normalizeBackgroundToolInput('Bash', foreground), foreground);

  const withoutKey = { command: 'echo hi' };
  assert.equal(normalizeBackgroundToolInput('Bash', withoutKey), withoutKey);

  const readInput = { file_path: '/tmp/a', run_in_background: true };
  assert.equal(normalizeBackgroundToolInput('Read', readInput), readInput);

  const nonObjectTask = { run_in_background: true };
  assert.notEqual(normalizeBackgroundToolInput('Bash', nonObjectTask), nonObjectTask);
});

test('withBackgroundTasksDisabled 返回同一对象便于链式调用', () => {
  const env: Record<string, string | undefined> = { A: '1' };
  assert.equal(withBackgroundTasksDisabled(env), env);
  assert.equal(env[DISABLE_BACKGROUND_TASKS_ENV], '1');
  assert.equal(env.A, '1');
});

test('applyReasoningEffortEnv 直通 max/xhigh 不再降级为 high，auto/undefined 剥离宿主残留', () => {
  assert.equal(applyReasoningEffortEnv({}, 'max')[REASONING_EFFORT_ENV_KEY], 'max');
  assert.equal(applyReasoningEffortEnv({}, 'xhigh')[REASONING_EFFORT_ENV_KEY], 'xhigh');
  assert.equal(applyReasoningEffortEnv({}, 'high')[REASONING_EFFORT_ENV_KEY], 'high');
  assert.equal(applyReasoningEffortEnv({}, 'medium')[REASONING_EFFORT_ENV_KEY], 'medium');
  assert.equal(applyReasoningEffortEnv({}, 'low')[REASONING_EFFORT_ENV_KEY], 'low');
  assert.equal(
    applyReasoningEffortEnv({ [REASONING_EFFORT_ENV_KEY]: 'max' }, 'auto')[REASONING_EFFORT_ENV_KEY],
    undefined,
  );
  assert.equal(
    applyReasoningEffortEnv({ [REASONING_EFFORT_ENV_KEY]: 'high' }, undefined)[REASONING_EFFORT_ENV_KEY],
    undefined,
  );
});
