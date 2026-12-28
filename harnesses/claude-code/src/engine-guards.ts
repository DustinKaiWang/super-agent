/** Engine-level guards and tool-input normalisation for the Claude Code SDK.
 *
 * Kept as pure functions (no SDK/query runtime dependency; SDK imports are
 * type-only) so they can be unit-tested without spawning a Claude Code
 * subprocess. */

import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';

/** Disable Claude Code background tasks (background Bash + background
 * subagents). In `stream-json` input mode the SDK only accepts `prompt`
 * commands, yet a finished background task enqueues an internal
 * `task-notification`, which makes the whole turn fail with
 * "only prompt commands are supported in streaming mode". */
export const DISABLE_BACKGROUND_TASKS_ENV = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';

/** Tools that can spawn background work through `run_in_background`. */
const BACKGROUND_CAPABLE_TOOLS = new Set(['Bash', 'Task', 'Agent']);

/** True when running as root on a non-Windows host (typical Linux container). */
export function isRootOnNonWindows(): boolean {
  return (
    process.platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0
  );
}

/** Force `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` for the child Claude Code
 * process. The harness cannot consume SDK background notifications in
 * stream-json mode, so the flag is always set rather than merely defaulted.
 * Returns the same object for call-site chaining. */
export function withBackgroundTasksDisabled(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  env[DISABLE_BACKGROUND_TASKS_ENV] = '1';
  return env;
}

/** Inject IS_SANDBOX=1 for a root-owned Linux container unless the caller
 * already set it explicitly. Returns the same object for call-site chaining. */
export function withSandboxEnv(
  env: Record<string, string | undefined>,
  isRoot: boolean = isRootOnNonWindows(),
): Record<string, string | undefined> {
  if (isRoot && env.IS_SANDBOX === undefined) {
    env.IS_SANDBOX = '1';
  }
  return env;
}

/** Env var the Claude Code CLI / Agent SDK reads to control thinking intensity. */
export const REASONING_EFFORT_ENV_KEY = 'CLAUDE_CODE_EFFORT_LEVEL';

/**
 * Apply the unified `reasoningEffort` to the child-process env (SDK & CLI alike).
 * - `'auto'` / undefined: never inject a limit, and strip any inherited value so a
 *   host-level `CLAUDE_CODE_EFFORT_LEVEL` cannot leak into the isolated turn.
 * - `'low' | 'medium' | 'high' | 'xhigh' | 'max'`: pass through directly
 *   (SDK 0.3.358 / CLI natively supports all five levels without downgrading `max`).
 */
export function applyReasoningEffortEnv(
  env: Record<string, string | undefined>,
  effort: string | undefined,
): Record<string, string | undefined> {
  if (!effort || effort === 'auto') {
    delete env[REASONING_EFFORT_ENV_KEY];
    return env;
  }
  env[REASONING_EFFORT_ENV_KEY] = effort;
  return env;
}

/** Apply all engine-level environment guards in one place so every path
 * (`run_turn`, `compact_session`, CLI or SDK) is covered. */
export function applyEngineEnvGuards(
  env: Record<string, string | undefined>,
  isRoot: boolean = isRootOnNonWindows(),
): Record<string, string | undefined> {
  withSandboxEnv(env, isRoot);
  withBackgroundTasksDisabled(env);
  return env;
}

/** Downgrade `run_in_background: true` to foreground synchronous execution for
 * tools that accept it. Returns the original object untouched when no change is
 * needed, so unrelated tool parameters are never altered. */
export function normalizeBackgroundToolInput(
  toolName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!BACKGROUND_CAPABLE_TOOLS.has(toolName)) return input;
  if (input.run_in_background !== true) return input;
  return { ...input, run_in_background: false };
}

/** Hook registry shape accepted by the Agent SDK `query({ options })`. */
export type HookRegistry = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/** Any tool input that asks the engine to run the call in the background. */
function isBackgroundToolInput(
  input: unknown,
): input is Record<string, unknown> & { run_in_background: true } {
  return (
    typeof input === 'object' &&
    input !== null &&
    !Array.isArray(input) &&
    (input as Record<string, unknown>).run_in_background === true
  );
}

/** `PreToolUse` hook that rewrites `run_in_background: true` to `false` for
 * every tool (Bash, Task, Agent, …) before execution.
 *
 * `canUseTool` is only registered in `default` mode, so it cannot guard
 * `bypassPermissions` (`full-auto`) or `/compact`. Hooks fire in every
 * permission mode. Per `PreToolUseHookSpecificOutput` in the SDK types, the
 * rewritten input is returned via `hookSpecificOutput.updatedInput`.
 *
 * `permissionDecision` is deliberately omitted: returning `'allow'` from a
 * hook bypasses the permission system (including read-only and the
 * workspace-auto approval prompt), while omitting it preserves the existing
 * permission flow untouched. */
export function createNoBackgroundPreToolUseHook(): HookCallback {
  return async (input: HookInput): Promise<SyncHookJSONOutput> => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    if (!isBackgroundToolInput(input.tool_input)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...input.tool_input, run_in_background: false },
      },
    };
  };
}

/** Full hook registry for `query({ options })`: a single matcher (all tools)
 * whose timeout applies to the rewrite hook. */
export function createBackgroundGuardHooks(): HookRegistry {
  return {
    PreToolUse: [
      {
        hooks: [createNoBackgroundPreToolUseHook()],
        timeout: 10,
      },
    ],
  };
}

/** Attach the background guard hooks to a `query()` options object without
 * clobbering hooks the caller may already have registered. Must be called for
 * every `query()` invocation, including `bypassPermissions` and `/compact`,
 * because hooks are the only guard that runs in every permission mode.
 * Returns the same object for call-site chaining. */
export function withBackgroundGuardHooks<T extends { hooks?: HookRegistry }>(options: T): T {
  const existing = options.hooks ?? {};
  const guard = createBackgroundGuardHooks();
  options.hooks = {
    ...existing,
    ...guard,
    PreToolUse: [...(existing.PreToolUse ?? []), ...(guard.PreToolUse ?? [])],
  };
  return options;
}
