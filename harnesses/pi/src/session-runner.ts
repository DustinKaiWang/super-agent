import fs from 'node:fs';
import path from 'node:path';
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEventListener,
  type CreateAgentSessionOptions,
  type PromptOptions,
} from '@mariozechner/pi-coding-agent';

type PiImageContent = NonNullable<PromptOptions['images']>[number];
import type {
  HarnessCommand,
  HarnessEvent,
  ImageAttachment,
  ProviderConfig,
} from '@super-agent/protocol';
import { createTurnEventMapper, type TurnEventSnapshot } from './events.js';
import {
  buildIsolatedAgentDir,
  buildIsolatedSessionDir,
  buildPiModel,
  DEFAULT_MAX_TOKENS,
  mapReasoningEffortToThinkingLevel,
  PI_PROVIDER_ID,
  validateApiKey,
} from './provider.js';
import { toolsForPermissionLevel } from './tools.js';

export type RunTurnCommand = Extract<HarnessCommand, { type: 'run_turn' }> & {
  systemPrompt?: string;
};

export type CompactSessionCommand = Extract<HarnessCommand, { type: 'compact_session' }>;

export interface ActiveSessionHandle {
  aborted: boolean;
  abort: () => Promise<void> | void;
}

export class ActiveSessionRegistry {
  private readonly active = new Map<string, ActiveSessionHandle>();

  register(sessionId: string, handle: ActiveSessionHandle): void {
    this.active.set(sessionId, handle);
  }

  unregister(sessionId: string, handle: ActiveSessionHandle): void {
    if (this.active.get(sessionId) === handle) {
      this.active.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<boolean> {
    const handle = this.active.get(sessionId);
    if (!handle) return false;
    handle.aborted = true;
    await Promise.resolve(handle.abort()).catch(() => {});
    return true;
  }
}

export type PiSessionLike = Pick<
  AgentSession,
  'subscribe' | 'prompt' | 'abort' | 'compact' | 'dispose' | 'sessionFile' | 'sessionId'
>;

export interface SessionRunnerDeps {
  tmpRoot?: string;
  createSession?: (options: CreateAgentSessionOptions) => Promise<{ session: PiSessionLike }>;
  registry?: ActiveSessionRegistry;
  now?: () => number;
  throttleMs?: number;
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve a persisted session file strictly within the isolated session directory.
 * Falls back to creating a fresh session when no valid match exists.
 */
export function resolveSessionManager(
  cwd: string,
  sessionDir: string,
  providerSessionId?: string | null,
): SessionManager {
  fs.mkdirSync(sessionDir, { recursive: true });
  const candidate = providerSessionId?.trim();
  if (candidate) {
    // 1. Direct JSONL path inside the isolated sessionDir.
    if (fs.existsSync(candidate) && isPathInsideDir(candidate, sessionDir)) {
      return SessionManager.open(candidate, sessionDir, cwd);
    }
    // 2. Match by session ID suffix / filename inside sessionDir.
    try {
      const files = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'));
      const matched = files.find((f) => f === candidate || f.includes(candidate));
      if (matched) {
        return SessionManager.open(path.join(sessionDir, matched), sessionDir, cwd);
      }
    } catch {
      // fall through to new session
    }
  }
  return SessionManager.create(cwd, sessionDir);
}

async function buildIsolatedResourceLoader(options: {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  systemPrompt?: string;
  systemAppend?: string;
}): Promise<DefaultResourceLoader> {
  const customSystem = options.systemPrompt?.trim();
  const appendText = options.systemAppend?.trim();
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: options.settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(customSystem
      ? { systemPromptOverride: () => customSystem }
      : {}),
    appendSystemPromptOverride: () => (appendText ? [appendText] : []),
  });
  await loader.reload();
  return loader;
}

function loadImageAttachments(attachments?: ImageAttachment[]): PiImageContent[] {
  if (!attachments || attachments.length === 0) return [];
  const images: PiImageContent[] = [];
  for (const att of attachments) {
    if (att.filePath && fs.existsSync(att.filePath)) {
      try {
        const data = fs.readFileSync(att.filePath).toString('base64');
        images.push({
          type: 'image',
          data,
          mimeType: att.mimeType || 'image/png',
        });
      } catch {
        // skip unreadable attachment
      }
    }
  }
  return images;
}

function summarizeText(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}

function resolveMaxTokens(options: CreateAgentSessionOptions): number {
  const maxTokens = options.model?.maxTokens;
  return typeof maxTokens === 'number' && Number.isFinite(maxTokens) ? maxTokens : DEFAULT_MAX_TOKENS;
}

/**
 * Diagnostic message for a run whose final assistant message was cut off by
 * the `maxTokens` cap (thinking and output share that budget on reasoning
 * models), so the caller never mistakes a truncated turn for a finished one.
 */
export function buildLengthTruncationMessage(
  snapshot: TurnEventSnapshot,
  maxTokens: number,
): string {
  const final = snapshot.finalAssistant;
  const outputTokens = final ? final.outputTokens : snapshot.usage.outputTokens;
  const toolCalls = final ? final.toolCallCount : 0;
  const visibleText = final ? final.hasVisibleText : Boolean(snapshot.text.trim());
  return (
    `Pi turn ended with stopReason=length: model thinking/output hit the maxTokens limit and was truncated ` +
    `(maxTokens=${maxTokens}, outputTokens=${outputTokens}, turnOutputTokens=${snapshot.usage.outputTokens}, ` +
    `toolCalls=${toolCalls}, visibleText=${visibleText}). The turn did not complete and is not reported as done.`
  );
}

async function createIsolatedSessionOptions(options: {
  sessionId: string;
  cwd: string;
  model: string;
  permissionLevel: RunTurnCommand['permissionLevel'];
  provider?: ProviderConfig;
  providerSessionId?: string | null;
  reasoningEffort?: RunTurnCommand['reasoningEffort'];
  systemPrompt?: string;
  systemAppend?: string;
  tmpRoot?: string;
}): Promise<CreateAgentSessionOptions> {
  const authCheck = validateApiKey(options.provider);
  if (!authCheck.ok) {
    throw Object.assign(new Error(authCheck.message), { code: authCheck.code });
  }

  const agentDir = buildIsolatedAgentDir(options.sessionId, options.tmpRoot);
  const sessionDir = buildIsolatedSessionDir(agentDir);
  fs.mkdirSync(sessionDir, { recursive: true });

  const authStorage = AuthStorage.inMemory();
  authStorage.setRuntimeApiKey(PI_PROVIDER_ID, authCheck.apiKey);

  const settingsManager = SettingsManager.inMemory({
    ...(options.provider?.autoCompactTokens
      ? { compaction: { enabled: true } }
      : {}),
  });

  const modelRegistry = ModelRegistry.inMemory(authStorage);
  const model = buildPiModel({
    model: options.model,
    provider: options.provider,
    sessionId: options.sessionId,
  });

  const sessionManager = resolveSessionManager(options.cwd, sessionDir, options.providerSessionId);
  const resourceLoader = await buildIsolatedResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    systemPrompt: options.systemPrompt,
    systemAppend: options.systemAppend,
  });

  const thinkingLevel = mapReasoningEffortToThinkingLevel(options.reasoningEffort);
  const tools = toolsForPermissionLevel(options.permissionLevel);

  return {
    cwd: options.cwd,
    agentDir,
    authStorage,
    modelRegistry,
    model,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    tools,
    resourceLoader,
    sessionManager,
    settingsManager,
  };
}

export async function handleRunTurn(
  cmd: RunTurnCommand,
  emit: (event: HarnessEvent) => void,
  deps: SessionRunnerDeps = {},
): Promise<void> {
  const authCheck = validateApiKey(cmd.provider);
  if (!authCheck.ok) {
    emit({
      type: 'error',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      code: authCheck.code,
      message: authCheck.message,
    });
    return;
  }

  const createSession = deps.createSession ?? createAgentSession;
  const registry = deps.registry ?? new ActiveSessionRegistry();
  let session: PiSessionLike | undefined;
  let unsubscribe: (() => void) | undefined;

  const handle: ActiveSessionHandle = {
    aborted: false,
    abort: async () => {
      if (session) {
        await session.abort();
      }
    },
  };
  registry.register(cmd.sessionId, handle);

  try {
    const options = await createIsolatedSessionOptions({
      sessionId: cmd.sessionId,
      cwd: cmd.cwd,
      model: cmd.model,
      permissionLevel: cmd.permissionLevel,
      provider: cmd.provider,
      providerSessionId: cmd.providerSessionId,
      reasoningEffort: cmd.reasoningEffort,
      systemPrompt: cmd.systemPrompt,
      systemAppend: cmd.systemAppend,
      tmpRoot: deps.tmpRoot,
    });

    const created = await createSession(options);
    session = created.session;

    if (handle.aborted) {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'CANCELLED',
        message: 'Turn cancelled',
      });
      return;
    }

    const mapper = createTurnEventMapper({
      sessionId: cmd.sessionId,
      emit,
      now: deps.now,
    });
    const listener: AgentSessionEventListener = (event) => mapper.handleEvent(event);
    unsubscribe = session.subscribe(listener);

    const images = loadImageAttachments(cmd.attachments);
    await session.prompt(cmd.prompt, images.length > 0 ? { images } : undefined);

    const snapshot = mapper.getSnapshot();

    if (handle.aborted || snapshot.stopReason === 'aborted') {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'CANCELLED',
        message: 'Turn cancelled',
      });
      return;
    }

    if (snapshot.stopReason === 'error') {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'PROVIDER_ERROR',
        message: snapshot.errorMessage || 'Pi SDK reported an error stopReason',
      });
      return;
    }

    // A run that closes on stopReason=length produced a truncated response,
    // not a finished one — surface it instead of silently completing.
    if (snapshot.stopReason === 'length') {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'OUTPUT_TRUNCATED',
        message: buildLengthTruncationMessage(snapshot, resolveMaxTokens(options)),
      });
      return;
    }

    const providerSessionId = session.sessionFile ?? session.sessionId ?? null;
    emit({
      type: 'turn_completed',
      sessionId: cmd.sessionId,
      providerSessionId,
      text: snapshot.text,
      summary: summarizeText(snapshot.text),
      usage: snapshot.usage,
      contextTokens: snapshot.contextTokens,
      contextTokensScope: snapshot.contextTokensScope,
    });
  } catch (err) {
    const code =
      handle.aborted
        ? 'CANCELLED'
        : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'RUN_TURN_ERROR';
    emit({
      type: 'error',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      code,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    unsubscribe?.();
    session?.dispose();
    registry.unregister(cmd.sessionId, handle);
  }
}

export async function handleCompactSession(
  cmd: CompactSessionCommand,
  emit: (event: HarnessEvent) => void,
  deps: SessionRunnerDeps = {},
): Promise<void> {
  const authCheck = validateApiKey(cmd.provider);
  if (!authCheck.ok) {
    emit({
      type: 'error',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      code: authCheck.code,
      message: authCheck.message,
    });
    return;
  }

  const createSession = deps.createSession ?? createAgentSession;
  const registry = deps.registry ?? new ActiveSessionRegistry();
  let session: PiSessionLike | undefined;

  const handle: ActiveSessionHandle = {
    aborted: false,
    abort: async () => {
      if (session) {
        await session.abort();
      }
    },
  };
  registry.register(cmd.sessionId, handle);

  try {
    const options = await createIsolatedSessionOptions({
      sessionId: cmd.sessionId,
      cwd: cmd.cwd,
      model: cmd.model,
      permissionLevel: cmd.permissionLevel,
      provider: cmd.provider,
      providerSessionId: cmd.providerSessionId,
      tmpRoot: deps.tmpRoot,
    });

    const created = await createSession(options);
    session = created.session;

    if (handle.aborted) {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'CANCELLED',
        message: 'Compaction cancelled',
      });
      return;
    }

    const result = await session.compact(cmd.customInstructions);

    if (handle.aborted) {
      emit({
        type: 'error',
        sessionId: cmd.sessionId,
        reqId: cmd.reqId,
        code: 'CANCELLED',
        message: 'Compaction cancelled',
      });
      return;
    }

    emit({
      type: 'compacted',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      providerSessionId: session.sessionFile ?? session.sessionId ?? null,
      trigger: 'manual',
      preTokens: result.tokensBefore,
      postTokens: null,
      summary: result.summary,
    });
  } catch (err) {
    emit({
      type: 'error',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      code: handle.aborted ? 'CANCELLED' : 'COMPACT_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    session?.dispose();
    registry.unregister(cmd.sessionId, handle);
  }
}
