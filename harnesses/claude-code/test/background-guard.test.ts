import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  DISABLE_BACKGROUND_TASKS_ENV,
  REASONING_EFFORT_ENV_KEY,
  applyEngineEnvGuards,
  applyReasoningEffortEnv,
  createBackgroundGuardHooks,
  createNoBackgroundPreToolUseHook,
  normalizeBackgroundToolInput,
  withBackgroundGuardHooks,
  withBackgroundTasksDisabled,
  type HookRegistry,
} from '../src/engine-guards.ts';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';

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

function preToolUseInput(toolName: string, toolInput: unknown): HookInput {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-test',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/tmp',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_test',
  };
}

const hookOptions = { signal: new AbortController().signal };

test('PreToolUse 钩子把 Bash / Agent / Task 的 run_in_background:true 改写为 false', async () => {
  const hook = createNoBackgroundPreToolUseHook();

  const cases: Array<[string, Record<string, unknown>]> = [
    ['Bash', { command: 'sleep 30', run_in_background: true }],
    ['Agent', { description: 'x', prompt: 'y', subagent_type: 'general-purpose', run_in_background: true }],
    ['Task', { description: 'x', prompt: 'y', run_in_background: true }],
  ];

  for (const [tool, input] of cases) {
    const result = await hook(preToolUseInput(tool, input), 'toolu_test', hookOptions);
    assert.ok('hookSpecificOutput' in result && result.hookSpecificOutput, `${tool} 应返回 hookSpecificOutput`);
    assert.equal(result.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.deepEqual(result.hookSpecificOutput.updatedInput, { ...input, run_in_background: false });
    // 不返回 permissionDecision：allow 会绕过只读/工作区审批，省略则保留原有权限流程。
    assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
    // 原始输入不被就地修改。
    assert.equal(input.run_in_background, true);
  }
});

test('PreToolUse 钩子对任意携带 run_in_background:true 的工具同样改写', async () => {
  const hook = createNoBackgroundPreToolUseHook();
  const result = await hook(preToolUseInput('SomeCustomTool', { run_in_background: true, k: 1 }), 't', hookOptions);
  assert.ok('hookSpecificOutput' in result && result.hookSpecificOutput);
  assert.deepEqual(result.hookSpecificOutput.updatedInput, { run_in_background: false, k: 1 });
});

test('PreToolUse 钩子对同步调用零干扰透传', async () => {
  const hook = createNoBackgroundPreToolUseHook();

  const falseFlag = await hook(
    preToolUseInput('Bash', { command: 'echo hi', run_in_background: false }),
    't',
    hookOptions,
  );
  assert.deepEqual(falseFlag, {});

  const noFlag = await hook(preToolUseInput('Bash', { command: 'echo hi' }), 't', hookOptions);
  assert.deepEqual(noFlag, {});

  const nonObject = await hook(preToolUseInput('Bash', 'echo hi'), 't', hookOptions);
  assert.deepEqual(nonObject, {});

  // 非 PreToolUse 事件不应被本钩子处理。
  const otherEvent = await hook(
    { hook_event_name: 'PostToolUse', session_id: 's', transcript_path: '/tmp/t', cwd: '/tmp', tool_name: 'Bash', tool_input: {}, tool_response: {}, tool_use_id: 't' } as unknown as HookInput,
    't',
    hookOptions,
  );
  assert.deepEqual(otherEvent, {});
});

test('bypassPermissions 模式下的 query options 必须挂载 PreToolUse 后台拦截钩子', async () => {
  const options: { permissionMode: string; allowDangerouslySkipPermissions: boolean; hooks?: HookRegistry } = {
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
  };
  const returned = withBackgroundGuardHooks(options);
  assert.equal(returned, options, '应返回同一 options 对象便于链式调用');
  assert.equal(options.permissionMode, 'bypassPermissions');

  const matchers = options.hooks?.PreToolUse ?? [];
  assert.ok(matchers.length >= 1, 'PreToolUse 钩子必须挂载');
  const hooks = matchers.flatMap((m) => m.hooks);
  assert.ok(hooks.length >= 1);

  for (const tool of ['Bash', 'Agent', 'Task']) {
    const result = await hooks[0](
      preToolUseInput(tool, { run_in_background: true, prompt: 'p' }),
      'toolu_test',
      hookOptions,
    );
    assert.ok('hookSpecificOutput' in result && result.hookSpecificOutput);
    assert.equal((result.hookSpecificOutput.updatedInput as Record<string, unknown>).run_in_background, false);
  }
});

test('withBackgroundGuardHooks 保留已有 hooks 并追加 PreToolUse 拦截器', async () => {
  let called = false;
  const existingHook = async () => {
    called = true;
    return {};
  };
  const options: { hooks?: HookRegistry } = {
    hooks: { PreToolUse: [{ hooks: [existingHook] }] },
  };
  withBackgroundGuardHooks(options);
  assert.equal(options.hooks?.PreToolUse?.length, 2);
  assert.equal(options.hooks?.PreToolUse?.[0].hooks[0], existingHook);
  assert.equal(called, false);
});

test('createBackgroundGuardHooks 覆盖全部工具并带超时', () => {
  const hooks = createBackgroundGuardHooks();
  assert.equal(hooks.PreToolUse?.length, 1);
  assert.equal(hooks.PreToolUse?.[0].matcher, undefined);
  assert.ok((hooks.PreToolUse?.[0].timeout ?? 0) > 0);
  assert.equal(typeof hooks.PreToolUse?.[0].hooks[0], 'function');
});

test('index.ts 在 run_turn 与 compact 两条 query 路径均挂载 withBackgroundGuardHooks', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const calls = source.match(/withBackgroundGuardHooks\(options\)/g) ?? [];
  assert.ok(calls.length >= 2, `run_turn 与 compact 都应挂载后台拦截钩子，实际挂载 ${calls.length} 处`);
  assert.ok(source.includes("permissionMode = 'bypassPermissions'"), 'full-auto 走 bypassPermissions 分支');
  assert.ok(source.includes("permissionMode: 'bypassPermissions'"), 'compact 默认走 bypassPermissions');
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
