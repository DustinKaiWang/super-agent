import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  applyEngineEnvGuards,
  applyReasoningEffortEnv,
  normalizeBackgroundToolInput,
  withBackgroundGuardHooks,
} from './engine-guards.js';
import {
  resolveRequiredClaudeExecutable,
  selectMcpServersDelivery,
  settingSourcesForMode,
  type ResolvedClaudeCli,
} from './cli-resolver.js';
import {
  computeSingleRequestContextTokens,
  resolveTurnContextFields,
} from './context-usage.js';
import {
  startAnthropicUsageProxy,
  type AnthropicUsageProxy,
} from './anthropic-usage-proxy.js';
import { CompactionLoopGuard } from './compaction-guard.js';
import {
  SessionLifecycleRegistry,
  spawnTrackedClaudeProcess,
  type SdkStreamHandle,
  type SpawnClaudeOptionsLike,
} from './session-lifecycle.js';
import { StreamActivityTracker } from './stream-activity.js';
import {
  extractClaudeUsage,
  reconcileClaudeCostUsd,
  type ClaudeCostBaseline,
} from '../usage-accounting.mjs';
import {
  HarnessCommandSchema,
  type ApprovalDecision,
  type CliStatus,
  type DetectedModel,
  type HarnessCommand,
  type HarnessEvent,
  type ImageAttachment,
  type PermissionLevel,
  type ProviderConfig,
} from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'TodoRead',
]);

const WORKSPACE_AUTO_SAFE_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'TodoWrite',
]);

const HOST_ENV_KEYS_TO_STRIP = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
];

const OFFICIAL_ANTHROPIC_HOST = "api.anthropic.com";

/** Hard cap on captured child-process stderr so a giant stack trace can never
 * be accumulated and echoed back to the control plane. */
const STDERR_CAPTURE_LIMIT = 4096;

interface BoundedStderrBuffer {
  text: string;
  seen: Set<string>;
}

function createStderrBuffer(): BoundedStderrBuffer {
  return { text: '', seen: new Set<string>() };
}

/** Append stderr chunks, de-duplicating repeated lines and retaining only the
 * tail within STDERR_CAPTURE_LIMIT characters. */
function appendBoundedStderr(buffer: BoundedStderrBuffer, chunk: string): void {
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || buffer.seen.has(line)) continue;
    buffer.seen.add(line);
    buffer.text += `${line}\n`;
  }
  if (buffer.text.length > STDERR_CAPTURE_LIMIT) {
    buffer.text = buffer.text.slice(buffer.text.length - STDERR_CAPTURE_LIMIT);
    buffer.seen = new Set(buffer.text.split('\n').filter((line) => line.length > 0));
  }
}

/** True when the provider points at a non-official relay endpoint. */
function isCustomAnthropicBaseUrl(baseUrl?: string): boolean {
  const raw = baseUrl?.trim();
  if (!raw) return false;
  try {
    return new URL(raw).hostname.toLowerCase() !== OFFICIAL_ANTHROPIC_HOST;
  } catch {
    // Explicit but unparseable URL — treat it as a custom relay for safety.
    return true;
  }
}

const SDK_STREAMING_QUEUE_ERROR = "only prompt commands are supported in streaming mode";

/** Annotate the stream-json background task queue limitation with actionable context. */
function explainSdkLimitation(message: string): string {
  if (!message.includes(SDK_STREAMING_QUEUE_ERROR)) return message;
  return [
    message,
    "",
    "[Super Agent 适配说明] 这是 Claude Agent SDK 在 stream-json 输入模式下的已知限制：",
    "SDK 内部会把后台任务完成通知（task-notification / 后台 Agent 通知）写入只接受用户 prompt 的命令队列，",
    "并在回合结束时抛出该错误。它并非模型、API Key 或 /compact 配置问题，可直接重试本轮。",
    "本引擎已在所有权限模式（含 full-auto / bypassPermissions 与 /compact）下通过",
    "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 与 PreToolUse 钩子把 run_in_background 改写为 false。",
    "若仍触发此错误，通常是外部 Claude Code CLI 版本过旧、不支持 PreToolUse 的 updatedInput 改写",
    "（本引擎对齐 SDK 0.3.358 / CLI 2.1.358）：请更新本机 CLI，并同步重建远端节点镜像",
    "（确认 Dockerfile 中 @anthropic-ai/claude-code 版本，然后执行 docker compose up -d --build）。",
  ].join("\n");
}

function emit(event: HarnessEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function expandHeaderTemplate(raw: string, sessionId?: string): string {
  if (!sessionId) return raw;
  return raw.replace(/\{\{\s*session_id\s*\}\}/g, sessionId);
}

function parseCustomHeaders(raw?: string, sessionId?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const expanded = expandHeaderTemplate(raw, sessionId);
  for (const line of expanded.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (m && m[1]) {
      out[m[1]] = m[2];
    }
  }
  return out;
}

function buildIsolatedEnv(provider?: ProviderConfig, sessionId?: string, model?: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of HOST_ENV_KEYS_TO_STRIP) {
    delete env[key];
  }
  // Strictly isolate Claude Agent SDK config dir per session so the external CLI NEVER
  // reads, writes, or concurrently corrupts host ~/.claude/, ~/.claude.json, or system OAuth credentials.
  const safeSid = (sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  const isolatedConfigDir = path.join(os.tmpdir(), 'super-agent-claude-sdk', safeSid);
  fs.mkdirSync(isolatedConfigDir, { recursive: true });
  env.CLAUDE_CONFIG_DIR = isolatedConfigDir;
  // Silence Anthropic 1P telemetry / non-essential traffic. Custom relays usually
  // do not implement /api/event_logging/batch, which otherwise spams stderr with
  // "1P event logging: N events failed to export".
  env.DISABLE_TELEMETRY = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

  const baseUrl = provider?.baseUrl?.trim();
  const apiKey = provider?.apiKey?.trim();
  const customHeaders = provider?.customHeaders?.trim();
  if (baseUrl) {
    env.ANTHROPIC_BASE_URL = baseUrl.replace(/\/+$/, '');
  }
  if (apiKey) {
    env.ANTHROPIC_API_KEY = apiKey;
    env.ANTHROPIC_AUTH_TOKEN = apiKey;
  }
  if (customHeaders) {
    env.ANTHROPIC_CUSTOM_HEADERS = expandHeaderTemplate(customHeaders, sessionId);
  }
  // SDK helper/subagent calls default to claude-haiku-4-5-20251001, which many
  // custom relays (e.g. OpenCode Go) do not expose. Map the Haiku and small-fast
  // aliases onto the user-selected model unless explicitly configured.
  const selectedModel = model?.trim();
  if (selectedModel && isCustomAnthropicBaseUrl(baseUrl)) {
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = env.ANTHROPIC_DEFAULT_HAIKU_MODEL || selectedModel;
    env.ANTHROPIC_SMALL_FAST_MODEL = env.ANTHROPIC_SMALL_FAST_MODEL || selectedModel;
    // Some relays (e.g. OpenCode Go) only expose the requested model and reject
    // the built-in sonnet/opus aliases with a 400. Map those aliases too.
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = env.ANTHROPIC_DEFAULT_SONNET_MODEL || selectedModel;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = env.ANTHROPIC_DEFAULT_OPUS_MODEL || selectedModel;
  }
  return env;
}

const cliVersionCache = new Map<string, string>();

async function queryCliVersion(resolved: ResolvedClaudeCli): Promise<string | undefined> {
  const cached = cliVersionCache.get(resolved.path);
  if (cached) return cached;
  const command = resolved.kind === 'script' ? process.execPath : resolved.path;
  const args = resolved.kind === 'script' ? [resolved.path, '--version'] : ['--version'];
  const { stdout } = await execFileAsync(command, args, {
    timeout: 6000,
    windowsHide: true,
  });
  const version = stdout.trim().split(/\r?\n/)[0] || 'installed';
  cliVersionCache.set(resolved.path, version);
  return version;
}

async function detectLocalClaudeCli(cliPath?: string): Promise<CliStatus> {
  // Resolve the real spawnable target first: `.cmd`/`.bat` shims are unwrapped
  // to the underlying `.js`/`.exe`, so `.cmd` never reaches spawn() directly.
  const required = resolveRequiredClaudeExecutable({ cliPath });
  if (!required.ok) {
    return {
      ok: false,
      binary: required.binary,
      message: required.message,
    };
  }
  const { resolved } = required;
  try {
    const version = (await queryCliVersion(resolved)) || 'installed';
    return { ok: true, binary: resolved.path, version, message: `外部 Claude Code CLI 可用 (${version})` };
  } catch (err) {
    return {
      ok: false,
      binary: resolved.path,
      message: `无法执行外部 Claude Code CLI (${resolved.path})：${err instanceof Error ? err.message : String(err)}。请确认已正确安装（npm install -g @anthropic-ai/claude-code）。`,
    };
  }
}

async function discoverModels(provider?: ProviderConfig): Promise<{ models: DetectedModel[]; cliStatus?: CliStatus }> {
  const models: DetectedModel[] = [
    { id: 'claude-opus-4-6', name: 'Opus 4.6', source: 'detected' },
    { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', source: 'detected' },
    { id: 'claude-haiku-4-5', name: 'Haiku 4.5', source: 'detected' },
  ];

  // Both SDK and CLI modes rely on the target node's external `claude` CLI
  // (SDK bundled 313MB native binaries are stripped from packaged artifacts).
  const cliStatus = await detectLocalClaudeCli(provider?.cliPath);

  // Local CLI mode: also read ~/.claude/settings.json models
  if (provider?.mode === 'cli') {
    const seen = new Set(models.map((m) => m.id));
    const addIfNew = (rawId: unknown) => {
      if (typeof rawId !== 'string') return;
      const id = rawId.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      models.push({ id, name: id, source: 'detected' });
    };
    try {
      const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        addIfNew(parsed.model);
        const envObj = parsed.env as Record<string, unknown> | undefined;
        if (envObj && typeof envObj === 'object') {
          for (const k of [
            'ANTHROPIC_MODEL',
            'ANTHROPIC_DEFAULT_OPUS_MODEL',
            'ANTHROPIC_DEFAULT_SONNET_MODEL',
            'ANTHROPIC_DEFAULT_HAIKU_MODEL',
          ]) {
            addIfNew(envObj[k]);
          }
        }
      }
    } catch {
      // ignore
    }
    return { models, cliStatus };
  }

  // SDK mode: query independent endpoint /v1/models
  const apiKey = provider?.apiKey?.trim();
  const baseUrl = (provider?.baseUrl?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
  if (apiKey) {
    const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
    try {
      const res = await fetch(endpoint, {
        headers: {
          'x-api-key': apiKey,
          Authorization: `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          ...parseCustomHeaders(provider?.customHeaders, 'probe'),
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
        if (Array.isArray(body.data) && body.data.length > 0) {
          const seen = new Set(models.map((m) => m.id));
          for (const item of body.data) {
            const id = item.id?.trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            models.push({ id, name: item.display_name?.trim() || id, source: 'detected' });
          }
        }
      }
    } catch {
      // fallback gracefully
    }
  }

  return { models, cliStatus };
}

const sessionLifecycle = new SessionLifecycleRegistry();
// Last cumulative `total_cost_usd` reported per adapter session, so each turn
// emits only its own delta (the server sums per-turn cost).
const lastCostBaselineBySession = new Map<string, ClaudeCostBaseline>();
const sessionFullAutoGranted = new Set<string>();
const pendingApprovals = new Map<string, { resolve: (decision: ApprovalDecision) => void }>();

async function* buildMultimodalPromptStream(
  promptText: string,
  attachments: ImageAttachment[],
  sessionId: string,
): AsyncGenerator<Record<string, unknown>, void, unknown> {
  const blocks: Array<Record<string, unknown>> = [];
  const validPaths: string[] = [];

  for (const att of attachments) {
    if (!att.filePath || !fs.existsSync(att.filePath)) continue;
    try {
      const data = fs.readFileSync(att.filePath).toString('base64');
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: att.mimeType || 'image/png',
          data,
        },
      });
      validPaths.push(att.filePath);
    } catch {
      // skip unreadable file
    }
  }

  const baseText = promptText.trim() || '请查看以上附带的图片并分析。';
  const textWithPaths =
    validPaths.length > 0
      ? `${baseText}\n\n[附带图片本地路径: ${validPaths.join(', ')}]`
      : baseText;

  blocks.push({ type: 'text', text: textWithPaths });

  yield {
    type: 'user',
    message: {
      role: 'user',
      content: blocks,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
  };
}

function formatToolInput(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'Bash' && typeof input.command === 'string') {
    return input.command;
  }
  if (typeof input.file_path === 'string') {
    return input.file_path;
  }
  try {
    const str = JSON.stringify(input);
    return str.length > 260 ? `${str.slice(0, 260)}…` : str;
  } catch {
    return String(input);
  }
}

/**
 * Resolve the target node's external `claude` executable for BOTH SDK and CLI
 * modes. Packaging strips the SDK's ~313MB bundled native binaries, so we never
 * leave `pathToClaudeCodeExecutable` unset or silently fall back.
 */
function requireExternalClaudeCli(
  provider: ProviderConfig | undefined,
): { ok: true; resolved: ResolvedClaudeCli } | { ok: false; message: string } {
  const required = resolveRequiredClaudeExecutable({ cliPath: provider?.cliPath });
  if (!required.ok) {
    return { ok: false, message: required.message };
  }
  if (required.resolved.warning) {
    process.stderr.write(`[claude-cli] ${required.resolved.warning}\n`);
  }
  return { ok: true, resolved: required.resolved };
}

async function handleRunTurn(cmd: Extract<HarnessCommand, { type: 'run_turn' }>): Promise<void> {
  const { sessionId } = cmd;
  const isCliMode = cmd.provider?.mode === 'cli';

  if (!isCliMode && !cmd.provider?.apiKey?.trim()) {
    emit({
      type: 'error',
      sessionId,
      code: 'CONFIG_REQUIRED',
      message: '尚未配置独立 API Key。请在「设置 → Claude Code」填写 API Key，或切换为「CLI 模式」复用本机已登录的 Claude Code。',
    });
    return;
  }

  const externalCli = requireExternalClaudeCli(cmd.provider);
  if (!externalCli.ok) {
    emit({
      type: 'error',
      sessionId,
      code: 'CONFIG_REQUIRED',
      message: externalCli.message,
    });
    return;
  }

  const turnEntry = sessionLifecycle.register(sessionId);
  const abortController = turnEntry.abortController;
  const activityTracker = new StreamActivityTracker();

  const permLevel: PermissionLevel = cmd.permissionLevel;
  let fullText = '';
  let capturedSessionId: string | null = cmd.providerSessionId ?? null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  // Real context occupancy of the most recent model request, sourced from the
  // latest `assistant` message's per-call Anthropic usage (input + cache read
  // + cache creation). Overwritten on every such message.
  let lastRequestContextTokens = 0;
  let costUsd: number | null = null;
  let lastApiError: string | null = null;
  let compactionLoopMessage: string | null = null;
  const stderrBuffer = createStderrBuffer();
  let usageProxy: AnthropicUsageProxy | null = null;
  const compactionGuard = new CompactionLoopGuard();

  try {
    const childEnv = applyReasoningEffortEnv(
      applyEngineEnvGuards(
        isCliMode ? { ...process.env } : buildIsolatedEnv(cmd.provider, sessionId, cmd.model),
      ),
      cmd.reasoningEffort,
    );
    if (cmd.provider?.fixAnthropicUsage === true || process.env.SA_ANTHROPIC_FIX_USAGE === '1') {
      const upstreamBaseUrl = childEnv.ANTHROPIC_BASE_URL?.trim();
      if (upstreamBaseUrl) {
        usageProxy = await startAnthropicUsageProxy({ upstreamBaseUrl });
        childEnv.ANTHROPIC_BASE_URL = usageProxy.baseUrl;
      }
    }
    const onStderr = (data: string) => {
      appendBoundedStderr(stderrBuffer, data);
      process.stderr.write(`[claude-sdk] ${data}`);
    };
    const options: Record<string, unknown> = {
      cwd: cmd.cwd,
      model: cmd.model,
      abortController,
      includePartialMessages: true,
      // CLI mode fully inherits host user settings (incl. `local` for
      // settings.local.json managed by cc-switch); SDK mode stays isolated.
      settingSources: settingSourcesForMode(isCliMode),
      // CLI mode inherits the full host env unchanged (cc-switch's ANTHROPIC_*
      // and login state are preserved); guards only ADD flags, never strip.
      // reasoningEffort is applied last so it works for both SDK and CLI modes.
      env: childEnv,
      stderr: onStderr,
      // Always invoke the target node's external `claude` CLI in both SDK and CLI modes.
      pathToClaudeCodeExecutable: externalCli.resolved.path,
      spawnClaudeCodeProcess: (spawnOpts: SpawnClaudeOptionsLike) =>
        spawnTrackedClaudeProcess(
          spawnOpts,
          (child) => sessionLifecycle.attachChild(turnEntry, child),
          onStderr,
        ),
    };
    // Hooks fire in every permission mode, unlike `canUseTool` (default mode
    // only): this is what protects bypassPermissions / full-auto from
    // spawning background tasks that enqueue non-prompt stream-json commands.
    withBackgroundGuardHooks(options);

    if (cmd.providerSessionId) {
      options.resume = cmd.providerSessionId;
    }

    if (cmd.systemAppend) {
      options.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: cmd.systemAppend,
      };
    }

    if (cmd.mcpServers && Object.keys(cmd.mcpServers).length > 0) {
      const mcpMap: Record<string, unknown> = {};
      for (const [name, cfg] of Object.entries(cmd.mcpServers)) {
        mcpMap[name] = {
          type: 'stdio',
          command: cfg.command,
          args: cfg.args ?? [],
          env: cfg.env ?? {},
        };
      }
      options.mcpServers = mcpMap;
      try {
        const version = await queryCliVersion(externalCli.resolved);
        const delivery = selectMcpServersDelivery(version);
        options.mcpServersDelivery = delivery;
        if (delivery === 'argv') {
          process.stderr.write(
            `[claude-cli] 检测到外部 Claude Code CLI (${version}) 低于 2.1.326，已切换 mcpServersDelivery='argv' 以兼容启动。\n`,
          );
        }
      } catch {
        // Keep SDK default ('initialize') when version probe fails.
      }
    }

    // read-only must never escalate to bypassPermissions, even if a prior
    // workspace-auto turn granted full-auto for this session.
    if (permLevel !== 'read-only' && (permLevel === 'full-auto' || sessionFullAutoGranted.has(sessionId))) {
      options.permissionMode = 'bypassPermissions';
      options.allowDangerouslySkipPermissions = true;
    } else {
      options.permissionMode = 'default';
      options.canUseTool = async (
        toolName: string,
        input: Record<string, unknown>,
      ): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> => {
        // Second line of defense: even if the engine flag is ignored, never let
        // a tool call spawn background work that would enqueue a non-prompt
        // `task-notification` into the stream-json input queue.
        const safeInput = normalizeBackgroundToolInput(toolName, input);

        if (toolName.startsWith('mcp__super_agent__') || toolName.startsWith('mcp__browser__')) {
          return { behavior: 'allow', updatedInput: safeInput };
        }

        if (permLevel === 'read-only') {
          if (READ_ONLY_TOOLS.has(toolName)) {
            return { behavior: 'allow', updatedInput: safeInput };
          }
          return {
            behavior: 'deny',
            message: `当前权限档位为「只读分析」，已阻止工具 ${toolName}。`,
          };
        }

        if (sessionFullAutoGranted.has(sessionId) || WORKSPACE_AUTO_SAFE_TOOLS.has(toolName)) {
          return { behavior: 'allow', updatedInput: safeInput };
        }

        const approvalId = `appr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const commandText = formatToolInput(toolName, safeInput);

        emit({
          type: 'permission_request',
          sessionId,
          approvalId,
          tool: toolName,
          command: commandText,
          reason: `当前权限档位为「工作区自动」，请确认执行 ${toolName} 操作。`,
        });

        const decision = await new Promise<ApprovalDecision>((resolve) => {
          pendingApprovals.set(approvalId, { resolve });
          abortController.signal.addEventListener(
            'abort',
            () => {
              pendingApprovals.delete(approvalId);
              resolve('deny');
            },
            { once: true },
          );
        });

        if (decision === 'allow_session') {
          sessionFullAutoGranted.add(sessionId);
          return { behavior: 'allow', updatedInput: safeInput };
        }
        if (decision === 'allow') {
          return { behavior: 'allow', updatedInput: safeInput };
        }
        return { behavior: 'deny', message: '用户拒绝了该操作。' };
      };
    }

    const validAttachments = (cmd.attachments ?? []).filter(
      (a) => Boolean(a.filePath && fs.existsSync(a.filePath)),
    );
    const promptInput =
      validAttachments.length > 0
        ? buildMultimodalPromptStream(cmd.prompt, validAttachments, capturedSessionId ?? sessionId)
        : cmd.prompt;

    const stream = query({
      prompt: promptInput as never,
      options: options as never,
    });
    sessionLifecycle.attachStream(turnEntry, stream as unknown as SdkStreamHandle);

    for await (const rawMsg of stream) {
      const msg = rawMsg as Record<string, unknown>;
      if (typeof msg.session_id === 'string' && msg.session_id) {
        capturedSessionId = msg.session_id;
      }

      if (msg.type === 'system') {
        const subtype = String(msg.subtype ?? '');
        if (subtype === 'compact_boundary') {
          const meta = (msg.compact_metadata ?? {}) as Record<string, unknown>;
          emit({
            type: 'compacted',
            sessionId,
            providerSessionId: capturedSessionId,
            trigger: meta.trigger === 'auto' ? 'auto' : 'manual',
            preTokens: typeof meta.pre_tokens === 'number' ? meta.pre_tokens : null,
            postTokens: null,
          });
          const guardResult = compactionGuard.recordCompaction();
          if (guardResult.tripped) {
            compactionLoopMessage = guardResult.message;
            emit({
              type: 'error',
              sessionId,
              code: 'COMPACTION_LOOP',
              message: guardResult.message,
            });
            abortController.abort();
            sessionLifecycle.cancel(sessionId, turnEntry);
            break;
          }
        }
        // `status: 'compacting'` messages are informational only.
        continue;
      }

      if (msg.type === 'stream_event' && msg.event && typeof msg.event === 'object') {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
          const delta = ev.delta as Record<string, unknown>;
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            activityTracker.noteTextDelta();
            fullText += delta.text;
            emit({ type: 'assistant_delta', sessionId, text: delta.text });
            continue;
          }
        }
        const activity = activityTracker.observeStreamEvent(ev);
        if (activity) {
          emit({
            type: 'activity',
            sessionId,
            phase: activity.phase,
            ...(activity.tool ? { tool: activity.tool } : {}),
          });
        }
        continue;
      }

      if (msg.type === 'assistant' && msg.message && typeof msg.message === 'object') {
        const messageObj = msg.message as Record<string, unknown>;
        const requestContextTokens = computeSingleRequestContextTokens(messageObj.usage);
        if (requestContextTokens !== null) {
          lastRequestContextTokens = requestContextTokens;
        }
        const content = Array.isArray(messageObj.content) ? messageObj.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_use' && typeof b.name === 'string') {
            compactionGuard.recordToolUse(b.name);
            emit({
              type: 'tool_call',
              sessionId,
              callId: typeof b.id === 'string' ? b.id : `call_${Date.now()}`,
              tool: b.name,
              input: formatToolInput(b.name, (b.input as Record<string, unknown>) ?? {}),
            });
          } else if (b.type === 'text' && typeof b.text === 'string' && !fullText) {
            fullText = b.text;
            emit({ type: 'assistant_delta', sessionId, text: b.text });
          }
        }
        continue;
      }

      if (msg.type === 'user' && msg.message && typeof msg.message === 'object') {
        const messageObj = msg.message as Record<string, unknown>;
        const content = Array.isArray(messageObj.content) ? messageObj.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_result') {
            const outText =
              typeof b.content === 'string'
                ? b.content
                : Array.isArray(b.content)
                  ? b.content
                      .map((c: unknown) =>
                        c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '',
                      )
                      .join('\n')
                  : JSON.stringify(b.content ?? '');
            emit({
              type: 'tool_result',
              sessionId,
              callId: typeof b.tool_use_id === 'string' ? b.tool_use_id : `res_${Date.now()}`,
              output: outText.length > 2000 ? `${outText.slice(0, 2000)}\n...(truncated)` : outText,
              isError: Boolean(b.is_error),
            });
          }
        }
        continue;
      }

      if (msg.type === 'result') {
        if (msg.is_error) {
          const errParts: string[] = [];
          if (typeof msg.result === 'string' && msg.result) errParts.push(msg.result);
          if (Array.isArray(msg.errors) && msg.errors.length > 0) {
            errParts.push(msg.errors.map((e) => String(e)).join('\n'));
          }
          if (errParts.length > 0) lastApiError = errParts.join('\n');
        }
        if (typeof msg.result === 'string' && msg.result && !fullText) {
          fullText = msg.result;
        }
        if (msg.usage && typeof msg.usage === 'object') {
          const usage = extractClaudeUsage(msg.usage);
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          cacheReadTokens = usage.cacheReadTokens;
          cacheCreationTokens = usage.cacheCreationTokens;
        }
        if (typeof msg.total_cost_usd === 'number' || typeof msg.cost_usd === 'number') {
          costUsd = reconcileClaudeCostUsd(lastCostBaselineBySession, {
            sessionId,
            providerSessionId: capturedSessionId,
            totalCostUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
            costUsd: typeof msg.cost_usd === 'number' ? msg.cost_usd : undefined,
          });
        }
      }
    }

    if (compactionLoopMessage) {
      return;
    }

    if (abortController.signal.aborted) {
      emit({ type: 'error', sessionId, code: 'CANCELLED', message: 'Turn cancelled' });
      return;
    }

    if (lastApiError) {
      emit({ type: 'error', sessionId, code: 'API_ERROR', message: explainSdkLimitation(lastApiError) });
      return;
    }

    const summary =
      fullText.trim().split(/\r?\n/).find((l) => l.trim().length > 0)?.slice(0, 160) || '本轮任务已执行完成。';

    const turnCompletedEvent = {
      type: 'turn_completed' as const,
      sessionId,
      providerSessionId: capturedSessionId,
      text: fullText.trim() || summary,
      summary,
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        costUsd,
        // Anthropic reports `input_tokens` uncached; cache buckets are separate.
        inputIncludesCache: false,
      },
      ...resolveTurnContextFields(lastRequestContextTokens),
    };
    emit(turnCompletedEvent);
  } catch (err) {
    const baseMsg = err instanceof Error ? err.message : String(err);
    const stderrText = stderrBuffer.text.trim();
    if (compactionLoopMessage) {
      // Already emitted a COMPACTION_LOOP error and aborted; do not downgrade
      // this to a generic CANCELLED.
      return;
    }
    const message = lastApiError
      ? explainSdkLimitation(lastApiError)
      : stderrText
        ? `${baseMsg}\n--- stderr ---\n${stderrText.slice(-1500)}`
        : baseMsg;
    emit({
      type: 'error',
      sessionId,
      code: abortController.signal.aborted ? 'CANCELLED' : lastApiError ? 'API_ERROR' : 'SDK_ERROR',
      message,
    });
  } finally {
    sessionLifecycle.cleanup(sessionId, turnEntry);
    if (usageProxy) {
      await usageProxy.close().catch(() => {});
    }
  }
}

async function handleCompactSession(cmd: Extract<HarnessCommand, { type: 'compact_session' }>): Promise<void> {
  const { sessionId } = cmd;
  const isCliMode = cmd.provider?.mode === 'cli';

  if (!isCliMode && !cmd.provider?.apiKey?.trim()) {
    emit({
      type: 'error',
      sessionId,
      reqId: cmd.reqId,
      code: 'CONFIG_REQUIRED',
      message: '尚未配置独立 API Key。请在「设置 → Claude Code」填写 API Key，或切换为「CLI 模式」。',
    });
    return;
  }

  const externalCli = requireExternalClaudeCli(cmd.provider);
  if (!externalCli.ok) {
    emit({
      type: 'error',
      sessionId,
      reqId: cmd.reqId,
      code: 'CONFIG_REQUIRED',
      message: externalCli.message,
    });
    return;
  }

  const providerSessionId = cmd.providerSessionId?.trim();
  if (!providerSessionId) {
    emit({
      type: 'error',
      sessionId,
      reqId: cmd.reqId,
      code: 'COMPACT_ERROR',
      message: '缺少可续聊的 providerSessionId，无法对历史会话执行原生 /compact。',
    });
    return;
  }

  const compactEntry = sessionLifecycle.register(sessionId);
  const abortController = compactEntry.abortController;

  let capturedSessionId: string | null = providerSessionId;
  let compactTrigger: 'manual' | 'auto' | null = null;
  let preTokens: number | null = null;
  let lastApiError: string | null = null;
  const stderrBuffer = createStderrBuffer();
  let usageProxy: AnthropicUsageProxy | null = null;

  try {
    const childEnv = applyEngineEnvGuards(
      isCliMode ? { ...process.env } : buildIsolatedEnv(cmd.provider, sessionId, cmd.model),
    );
    if (cmd.provider?.fixAnthropicUsage === true || process.env.SA_ANTHROPIC_FIX_USAGE === '1') {
      const upstreamBaseUrl = childEnv.ANTHROPIC_BASE_URL?.trim();
      if (upstreamBaseUrl) {
        usageProxy = await startAnthropicUsageProxy({ upstreamBaseUrl });
        childEnv.ANTHROPIC_BASE_URL = usageProxy.baseUrl;
      }
    }
    const onStderr = (data: string) => {
      appendBoundedStderr(stderrBuffer, data);
      process.stderr.write(`[claude-sdk] ${data}`);
    };
    const options: Record<string, unknown> = {
      cwd: cmd.cwd,
      model: cmd.model,
      resume: providerSessionId,
      abortController,
      includePartialMessages: true,
      settingSources: settingSourcesForMode(isCliMode),
      env: childEnv,
      // read-only compaction must never request root bypass. /compact itself
      // needs no mutating tools, so plain default mode is sufficient here.
      ...(cmd.permissionLevel === 'read-only'
        ? { permissionMode: 'default' }
        : { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }),
      stderr: onStderr,
      pathToClaudeCodeExecutable: externalCli.resolved.path,
      spawnClaudeCodeProcess: (spawnOpts: SpawnClaudeOptionsLike) =>
        spawnTrackedClaudeProcess(
          spawnOpts,
          (child) => sessionLifecycle.attachChild(compactEntry, child),
          onStderr,
        ),
    };
    // /compact defaults to bypassPermissions, where canUseTool is not mounted.
    withBackgroundGuardHooks(options);

    const prompt = cmd.customInstructions?.trim()
      ? `/compact ${cmd.customInstructions.trim()}`
      : '/compact';

    const stream = query({ prompt: prompt as never, options: options as never });
    sessionLifecycle.attachStream(compactEntry, stream as unknown as SdkStreamHandle);

    for await (const rawMsg of stream) {
      const msg = rawMsg as Record<string, unknown>;
      if (typeof msg.session_id === 'string' && msg.session_id) {
        capturedSessionId = msg.session_id;
      }

      if (msg.type === 'system') {
        const subtype = String(msg.subtype ?? '');
        if (subtype === 'compact_boundary') {
          const meta = (msg.compact_metadata ?? {}) as Record<string, unknown>;
          compactTrigger = meta.trigger === 'auto' ? 'auto' : 'manual';
          if (typeof meta.pre_tokens === 'number') preTokens = meta.pre_tokens;
        }
        // `status: 'compacting'` messages are informational only.
        continue;
      }

      if (msg.type === 'result' && msg.is_error) {
        const errParts: string[] = [];
        if (typeof msg.result === 'string' && msg.result) errParts.push(msg.result);
        if (Array.isArray(msg.errors) && msg.errors.length > 0) {
          errParts.push(msg.errors.map((e) => String(e)).join('\n'));
        }
        if (errParts.length > 0) lastApiError = errParts.join('\n');
      }
    }

    if (abortController.signal.aborted) {
      emit({
        type: 'error',
        sessionId,
        reqId: cmd.reqId,
        code: 'CANCELLED',
        message: 'Compaction cancelled',
      });
      return;
    }

    if (lastApiError) {
      emit({
        type: 'error',
        sessionId,
        reqId: cmd.reqId,
        code: 'COMPACT_ERROR',
        message: explainSdkLimitation(lastApiError),
      });
      return;
    }

    if (!compactTrigger) {
      emit({
        type: 'error',
        sessionId,
        reqId: cmd.reqId,
        code: 'COMPACT_NOT_CONFIRMED',
        message: '原生压缩未返回 compact_boundary，无法确认压缩成功，已放弃标记为已压缩。',
      });
      return;
    }

    emit({
      type: 'compacted',
      sessionId,
      reqId: cmd.reqId,
      providerSessionId: capturedSessionId,
      trigger: compactTrigger,
      preTokens,
      postTokens: null,
    });
  } catch (err) {
    const baseMsg = err instanceof Error ? err.message : String(err);
    const stderrText = stderrBuffer.text.trim();
    const message = lastApiError
      ? explainSdkLimitation(lastApiError)
      : stderrText
        ? `${baseMsg}\n--- stderr ---\n${stderrText.slice(-1500)}`
        : baseMsg;
    emit({
      type: 'error',
      sessionId,
      reqId: cmd.reqId,
      code: abortController.signal.aborted ? 'CANCELLED' : 'COMPACT_ERROR',
      message,
    });
  } finally {
    sessionLifecycle.cleanup(sessionId, compactEntry);
    if (usageProxy) {
      await usageProxy.close().catch(() => {});
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let cmd: HarnessCommand;
  try {
    cmd = HarnessCommandSchema.parse(JSON.parse(trimmed));
  } catch (err) {
    emit({
      type: 'error',
      code: 'INVALID_COMMAND',
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  switch (cmd.type) {
    case 'probe': {
      void discoverModels(cmd.provider).then(({ models, cliStatus }) => {
        emit({
          type: 'probe_result',
          reqId: cmd.reqId,
          models,
          cliStatus,
          features: {
            resume: true,
            modelSwitchInSession: true,
            mcp: true,
          },
          version: cliStatus?.version || '0.1.0',
        });
      });
      break;
    }
    case 'run_turn': {
      void handleRunTurn(cmd);
      break;
    }
    case 'compact_session': {
      void handleCompactSession(cmd);
      break;
    }
    case 'approval_response': {
      const pending = pendingApprovals.get(cmd.approvalId);
      if (pending) {
        pendingApprovals.delete(cmd.approvalId);
        pending.resolve(cmd.decision);
      }
      break;
    }
    case 'cancel': {
      sessionLifecycle.cancel(cmd.sessionId);
      break;
    }
  }
});
