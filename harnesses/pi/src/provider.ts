import os from 'node:os';
import path from 'node:path';
import type { AgentSession, CreateAgentSessionOptions } from '@mariozechner/pi-coding-agent';
import type { ProviderConfig, ReasoningEffort } from '@super-agent/protocol';

export type PiThinkingLevel = NonNullable<CreateAgentSessionOptions['thinkingLevel']>;
export type PiModel = NonNullable<AgentSession['model']>;

export type PiProtocol = 'anthropic' | 'openai-chat' | 'openai-responses';
export type PiApi = 'anthropic-messages' | 'openai-completions' | 'openai-responses';

export const PI_PROVIDER_ID = 'super-agent';

const DEFAULT_BASE_URLS: Record<PiProtocol, string> = {
  anthropic: 'https://api.anthropic.com',
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
};

const DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * Per-response output budget. On reasoning models (notably the Anthropic
 * protocol) extended thinking and visible output/tool-call blocks share this
 * single `max_tokens` budget, so a too-small cap makes the first turn spend
 * everything on thinking and get truncated with no tool call and no text.
 * Keep it high enough that thinking + output fit in one response.
 */
export const DEFAULT_MAX_TOKENS = 64_000;

export function normalizeProtocol(rawProtocol?: string, baseUrl?: string): PiProtocol {
  const normalized = rawProtocol?.trim().toLowerCase();
  if (normalized === 'anthropic' || normalized === 'anthropic-messages') {
    return 'anthropic';
  }
  if (normalized === 'openai-responses' || normalized === 'responses') {
    return 'openai-responses';
  }
  if (normalized === 'openai-chat' || normalized === 'openai-completions' || normalized === 'openai') {
    return 'openai-chat';
  }

  const url = baseUrl?.trim().toLowerCase() ?? '';
  if (url.includes('api.anthropic.com') || url.includes('/anthropic')) {
    return 'anthropic';
  }
  return 'openai-chat';
}

export function mapProtocolToPiApi(protocol: PiProtocol): PiApi {
  switch (protocol) {
    case 'anthropic':
      return 'anthropic-messages';
    case 'openai-responses':
      return 'openai-responses';
    case 'openai-chat':
    default:
      return 'openai-completions';
  }
}

export function resolveBaseUrl(protocol: PiProtocol, rawBaseUrl?: string): string {
  const trimmed = rawBaseUrl?.trim();
  if (!trimmed) {
    return DEFAULT_BASE_URLS[protocol];
  }
  return trimmed.replace(/\/+$/, '');
}

export function expandHeaderTemplate(raw: string, sessionId?: string): string {
  if (!sessionId) return raw;
  return raw.replace(/\{\{\s*session_id\s*\}\}/g, sessionId);
}

export function parseCustomHeaders(raw?: string, sessionId?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const expanded = expandHeaderTemplate(raw, sessionId);
  for (const line of expanded.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (match && match[1]) {
      out[match[1]] = match[2];
    }
  }
  return out;
}

/**
 * Map Super Agent `reasoningEffort` to Pi `ThinkingLevel`.
 * `'auto'` and `undefined` return `undefined` so the harness does not force a level.
 */
export function mapReasoningEffortToThinkingLevel(
  effort?: ReasoningEffort,
): PiThinkingLevel | undefined {
  switch (effort) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'max':
      return 'xhigh';
    case 'auto':
    case undefined:
    default:
      return undefined;
  }
}

export function sanitizeSessionId(sessionId?: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Isolated per-session agent directory under OS temp.
 * Guarantees the adapter never reads or mutates host `~/.pi/agent`.
 */
export function buildIsolatedAgentDir(sessionId?: string, tmpRoot?: string): string {
  const root = tmpRoot ?? os.tmpdir();
  return path.join(root, 'super-agent-pi-sdk', sanitizeSessionId(sessionId));
}

export function buildIsolatedSessionDir(agentDir: string): string {
  return path.join(agentDir, 'sessions');
}

export function validateApiKey(
  provider?: ProviderConfig,
): { ok: true; apiKey: string } | { ok: false; code: 'CONFIG_REQUIRED'; message: string } {
  const apiKey = provider?.apiKey?.trim();
  if (!apiKey) {
    return {
      ok: false,
      code: 'CONFIG_REQUIRED',
      message: 'Pi harness requires provider.apiKey; host ~/.pi credentials are intentionally isolated and not read.',
    };
  }
  return { ok: true, apiKey };
}

export interface BuildPiModelInput {
  model: string;
  provider?: ProviderConfig;
  sessionId?: string;
}

/**
 * Dynamically construct a Pi SDK `Model<PiApi>` descriptor for any supported
 * protocol and custom relay endpoint.
 */
export function buildPiModel(input: BuildPiModelInput): PiModel & { api: PiApi } {
  const modelId = input.model.trim();
  const protocol = normalizeProtocol(input.provider?.protocol, input.provider?.baseUrl);
  const api = mapProtocolToPiApi(protocol);
  const baseUrl = resolveBaseUrl(protocol, input.provider?.baseUrl);
  const headers = parseCustomHeaders(input.provider?.customHeaders, input.sessionId);

  const model: PiModel & { api: PiApi } = {
    id: modelId,
    name: modelId,
    api,
    provider: PI_PROVIDER_ID,
    baseUrl,
    reasoning: true,
    input: ['text', 'image'],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };

  return model;
}
