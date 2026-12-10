/** Engine-level guards and tool-input normalisation for the Claude Code SDK.
 *
 * Kept as pure functions (no SDK/query dependency) so they can be unit-tested
 * without spawning a Claude Code subprocess. */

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
