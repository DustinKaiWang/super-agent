import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

export type McpBridgeRole = 'commander' | 'goal_runner' | 'global';

export interface McpBridgeConfig {
  apiUrl: string;
  projectId: string;
  commanderSessionId: string;
  role: McpBridgeRole;
  runtimeFile?: string;
}

export type McpToolRequest =
  | {
      method: 'GET';
      path: string;
      query: Record<string, string | undefined>;
    }
  | {
      method: 'POST';
      path: string;
      body: Record<string, unknown>;
    };

const DEFAULT_API_URL = 'http://127.0.0.1:4310';
const INTERNAL_MCP_PREFIX = '/api/internal/mcp';

export function resolveMcpRole(
  rawRole: string | undefined = process.env.SUPER_AGENT_MCP_ROLE,
): McpBridgeRole {
  const normalized = (rawRole ?? '').trim().toLowerCase();
  if (normalized === 'global' || normalized === 'global_chat') return 'global';
  if (normalized === 'goal_runner') return 'goal_runner';
  return 'commander';
}

export function resolveMcpBridgeConfig(
  env: Record<string, string | undefined> = process.env,
): McpBridgeConfig {
  const rawApiUrl = env.SUPER_AGENT_API_URL || env.SUPER_AGENT_API_BASE || DEFAULT_API_URL;
  const runtimeFile = (env.SUPER_AGENT_RUNTIME_FILE ?? '').trim();
  return {
    apiUrl: rawApiUrl.replace(/\/+$/, '') || DEFAULT_API_URL,
    projectId: env.SUPER_AGENT_PROJECT_ID || '',
    commanderSessionId: env.SUPER_AGENT_COMMANDER_SESSION_ID || env.SUPER_AGENT_COMMANDER_ID || '',
    role: resolveMcpRole(env.SUPER_AGENT_MCP_ROLE),
    ...(runtimeFile ? { runtimeFile } : {}),
  };
}

const RECONNECTABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

function extractErrorCauseDetail(err: unknown): { detail: string; codes: string[] } {
  const parts: string[] = [];
  const codes: string[] = [];
  if (!err || typeof err !== 'object') return { detail: '', codes };
  const record = err as { code?: unknown; cause?: unknown; message?: unknown };
  if (typeof record.code === 'string' && record.code) {
    codes.push(record.code);
  }
  const cause = record.cause;
  if (cause && typeof cause === 'object') {
    const c = cause as {
      code?: unknown;
      address?: unknown;
      port?: unknown;
      message?: unknown;
      errors?: unknown;
    };
    const subParts: string[] = [];
    if (typeof c.code === 'string' && c.code) {
      codes.push(c.code);
      subParts.push(c.code);
    }
    if (typeof c.address === 'string' && c.address) {
      subParts.push(c.port !== undefined ? `${c.address}:${String(c.port)}` : c.address);
    }
    if (subParts.length > 0) {
      parts.push(subParts.join(' '));
    } else if (Array.isArray(c.errors) && c.errors.length > 0) {
      const innerParts: string[] = [];
      for (const inner of c.errors) {
        if (!inner || typeof inner !== 'object') continue;
        const item = inner as { code?: unknown; address?: unknown; port?: unknown; message?: unknown };
        const innerLabel: string[] = [];
        if (typeof item.code === 'string' && item.code) {
          codes.push(item.code);
          innerLabel.push(item.code);
        }
        if (typeof item.address === 'string' && item.address) {
          innerLabel.push(item.port !== undefined ? `${item.address}:${String(item.port)}` : item.address);
        }
        if (innerLabel.length > 0) innerParts.push(innerLabel.join(' '));
        else if (typeof item.message === 'string' && item.message) innerParts.push(item.message);
      }
      if (innerParts.length > 0) parts.push(innerParts.join(', '));
    } else if (typeof c.message === 'string' && c.message) {
      parts.push(c.message);
    }
  }
  return { detail: parts.join('; '), codes };
}

export function formatMcpFetchError(err: unknown, method: string, url: string): string {
  const baseMessage = err instanceof Error ? err.message : String(err);
  const { detail } = extractErrorCauseDetail(err);
  if (detail) {
    return `${baseMessage} (${detail}) [${method} ${url}]`;
  }
  return `${baseMessage} [${method} ${url}]`;
}

function isReconnectableNetworkError(err: unknown): boolean {
  const baseMessage = err instanceof Error ? err.message : String(err);
  if (/fetch failed/i.test(baseMessage)) return true;
  const { codes } = extractErrorCauseDetail(err);
  return codes.some((code) => RECONNECTABLE_ERROR_CODES.has(code));
}

function readDiscoveredApiUrl(runtimeFile: string | undefined): string | null {
  if (!runtimeFile) return null;
  try {
    const raw = readFileSync(runtimeFile, 'utf8');
    const parsed = JSON.parse(raw) as { apiBaseUrl?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.apiBaseUrl !== 'string') return null;
    const normalized = parsed.apiBaseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(normalized)) return null;
    return normalized;
  } catch {
    return null;
  }
}

async function fetchWithRuntimeReconnect(
  config: McpBridgeConfig,
  method: 'GET' | 'POST',
  pathAndQuery: string,
  init?: RequestInit,
): Promise<Response> {
  const currentBase = config.apiUrl.replace(/\/+$/, '');
  const targetUrl = `${currentBase}${pathAndQuery}`;
  try {
    return await fetch(targetUrl, init);
  } catch (err) {
    if (isReconnectableNetworkError(err)) {
      const discovered = readDiscoveredApiUrl(config.runtimeFile);
      if (discovered && discovered !== currentBase) {
        config.apiUrl = discovered;
        const retryUrl = `${discovered}${pathAndQuery}`;
        try {
          return await fetch(retryUrl, init);
        } catch (retryErr) {
          throw new Error(formatMcpFetchError(retryErr, method, retryUrl), { cause: retryErr });
        }
      }
    }
    throw new Error(formatMcpFetchError(err, method, targetUrl), { cause: err });
  }
}

function stringifyErrorValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatFailedCriterion(criterion: unknown): string {
  if (typeof criterion === 'string') return `- ${criterion}`;
  if (criterion && typeof criterion === 'object' && !Array.isArray(criterion)) {
    const record = criterion as Record<string, unknown>;
    const fields: string[] = [];
    const id = record.id ?? record.criterionId;
    if (id !== undefined) fields.push(`id=${String(id)}`);
    if (record.title !== undefined) fields.push(`title=${stringifyErrorValue(record.title)}`);
    if (record.required !== undefined) fields.push(`required=${String(record.required)}`);
    if (record.status !== undefined) fields.push(`status=${String(record.status)}`);
    if (fields.length > 0) return `- ${fields.join(' | ')}`;
  }
  return `- ${stringifyErrorValue(criterion)}`;
}

export function formatControlPlaneError(status: number, rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `Control Plane error (${status}): empty response`;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    parsed = undefined;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const body = parsed as Record<string, unknown>;
    const lines = [`Control Plane error (${status})`];
    if (body.error !== undefined) {
      lines.push(`error: ${stringifyErrorValue(body.error)}`);
    } else if (body.message !== undefined) {
      lines.push(`error: ${stringifyErrorValue(body.message)}`);
    }
    if (Array.isArray(body.failedCriteria)) {
      lines.push(`failedCriteria (${body.failedCriteria.length}):`);
      if (body.failedCriteria.length === 0) {
        lines.push('- (empty)');
      } else {
        for (const criterion of body.failedCriteria) {
          lines.push(formatFailedCriterion(criterion));
        }
      }
    } else if (body.failedCriteria !== undefined) {
      lines.push(`failedCriteria: ${stringifyErrorValue(body.failedCriteria)}`);
    }
    if (lines.length > 1) return lines.join('\n');
  }

  return `Control Plane error (${status}): ${trimmed}`;
}

const COMMANDER_TOOLS: Tool[] = [
  {
    name: 'list_nodes_and_capabilities',
      description:
        "List execution Nodes (OS, host/docker runtime, live CPU/RAM/Disk/GPU, activeOperators, enabled flag, and `toolchains` with available `python`/`uv`/`ffmpeg`/`libreoffice`/`oda` versions for toolchain-aware routing) and currently enabled Harnesses & Models with aggregated availability (available / unavailable + reason). Also returns `recommendedRoutes`: the top-10 scored node+harness+model routes with score/status/tier/reasons/lastError, and `activeOperatorsSummary`: the current project's in-flight Operators (up to 10, with any patrol warning). Offline nodes are hidden by default; only enabled online nodes are listed in availableOnNodes. Always call this before dispatching Operators.",
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: {
            type: 'boolean',
            description: 'Optional flag to include offline nodes (default false). Disabled nodes appear with enabled:false.',
          },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'dispatch_operator',
      description:
        'Spawn a new Operator worker session with a locked Node/Harness/Model, isolated git worktree/branch, and task prompt. nodeId/harnessId/modelId are optional: when omitted, the control plane auto-selects the best route; any explicitly passed field becomes a hard constraint. Operators run asynchronously and notify you upon completion.',
      inputSchema: {
        type: 'object',
        required: ['title', 'prompt'],
        properties: {
          title: { type: 'string', description: 'Short descriptive task title for the Operator.' },
          nodeId: { type: 'string', description: 'Optional target Node ID (auto-selected when omitted).' },
          harnessId: { type: 'string', description: 'Optional enabled Harness ID (auto-selected when omitted).' },
          credentialId: { type: 'string', description: 'Optional target Credential ID to disambiguate same-name models across credentials (auto-selected when omitted).' },
          modelId: { type: 'string', description: 'Optional enabled Model ID under the harness (auto-selected when omitted).' },
          tier: {
            type: 'string',
            enum: ['fast', 'balanced', 'strong'],
            description: 'Optional routing tier: fast for cheap/quick tasks, strong for complex work; omitted lets scoring balance automatically.',
          },
          preferOs: {
            type: 'string',
            enum: ['windows', 'linux', 'darwin'],
            description: 'Optional OS affinity for the target node.',
          },
          permissionLevel: {
            type: 'string',
            enum: ['read-only', 'workspace-auto', 'full-auto'],
            description: 'Permission level for this Operator.',
          },
          reasoningEffort: {
            type: 'string',
            enum: ['auto', 'low', 'medium', 'high', 'max'],
            description:
              "Unified thinking intensity for this Operator. Defaults to 'auto' (engine decides). Use 'low' for simple research/small edits, 'high' or 'max' for complex debugging/refactors.",
          },
          repoId: {
            type: 'string',
            description:
              'Optional target sub-repo ID for multi-git workspaces (required when dispatching a write Operator in a multi-git workspace; omit for read-only tasks or single-git/no-git).',
          },
          writeAccess: {
            type: 'string',
            enum: ['readonly', 'write'],
            description:
              'Optional write intent hint: readonly tasks skip worktree/write-lock and share workspace root; write tasks isolate changes (worktree for git repos, serialized write-lock + shadow diff for no-git).',
          },
          prompt: { type: 'string', description: 'Clear task specification, scope, and acceptance criteria.' },
          goalId: {
            type: 'string',
            description:
              'Optional Goal id to bind this Operator to: it runs on the Goal integration branch and merges back into it (use after taking a Goal over). Omit for a plain, Goal-less dispatch.',
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'send_to_operator',
      description: 'Send follow-up instructions or code review feedback to an existing Operator (reusing its worktree and native session). Also supports passing modelId to switch to another enabled model under the same harness and resume in place after quota/429 or single-model failures without losing progress.',
      inputSchema: {
        type: 'object',
        required: ['operatorId', 'prompt'],
        properties: {
          operatorId: { type: 'string' },
          prompt: { type: 'string' },
          modelId: {
            type: 'string',
            description:
              "Optional enabled model ID under the Operator's current harness to switch to before sending this follow-up (same-harness only; cannot switch harness or node).",
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'inspect_operator',
      description:
        'Inspect an Operator status, structured summary, changed files, live progress, and recent messages (without verbose internal tool logs). Git diff is omitted by default to save tokens (`diffOmitted: true`): pass `includeDiff: true` to fetch line-level diff (capped at 250 lines total), and optionally `file` to filter one file. Only Operators belonging to the current project are accessible.',
      inputSchema: {
        type: 'object',
        required: ['operatorId'],
        properties: {
          operatorId: { type: 'string' },
          recentMessages: {
            type: 'number',
            description: 'Optional number of recent messages to include (0-10, default 3).',
          },
          includeDiff: {
            type: 'boolean',
            description:
              'Optional: include git diff (default false). Keep false for cheap inspection; set true only when line-level changes are needed.',
          },
          file: {
            type: 'string',
            description:
              'Optional single-file path filter; only applied when includeDiff is true.',
          },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'merge_operator_branch',
      description: 'Merge a completed Operator branch into the project default branch after reviewing its diff.',
      inputSchema: {
        type: 'object',
        required: ['operatorId'],
        properties: {
          operatorId: { type: 'string' },
          commitMessage: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'stop_operator',
      description: 'Cancel and stop a currently running Operator.',
      inputSchema: {
        type: 'object',
        required: ['operatorId'],
        properties: {
          operatorId: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'routing_policy',
      description:
        'Read or update the global model & harness routing policy injected into Commander and Pelican prompts. Always call action="get" before action="set" to merge incrementally; only update after a benchmark or explicit user request.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['get', 'set'],
            description: 'get to read the current policy, set to replace it.',
          },
          content: {
            type: 'string',
            description:
              'New policy content (required when action="set", max 4000 characters; empty string clears the policy).',
          },
          reason: {
            type: 'string',
            description: 'Optional short reason for this change, e.g. "写入三引擎同模型实测结论".',
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'operator_pool',
      description:
        'Commander-only tool to inspect or manage the Operator dispatch pool (credential-scoped model routing whitelist). Defaults to scope="global"; pass scope="project" to inspect or adjust the current project model whitelist (project_model_overrides). STRICTLY scoped to operator_pool / current project whitelist: cannot touch credentials, API keys, Commander config, Pelican config, or other projects.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          scope: {
            type: 'string',
            enum: ['global', 'project'],
            default: 'global',
            description: 'Target scope: "global" (default) for the global Operator dispatch pool, or "project" for the current project whitelist.',
          },
          projectId: {
            type: 'string',
            description: 'Optional target project id when scope="project" (defaults to the current Commander session project; cross-project access is forbidden).',
          },
          action: {
            type: 'string',
            enum: ['get', 'list', 'add', 'remove', 'enable', 'disable', 'set', 'reset'],
            description: 'Pool operation to perform.',
          },
          credentialId: { type: 'string', description: 'Exact credential id owning the route (when scope="project", enables batch toggling all harnesses for credentialId + modelId).' },
          harnessId: { type: 'string', description: 'Exact harness id owning the route.' },
          modelId: { type: 'string', description: 'Model id to add/remove/enable/disable.' },
          weight: {
            type: 'integer',
            minimum: 0,
            maximum: 100,
            default: 50,
            description: 'Optional real-time dispatch quota weight (0-100, default 50). Higher weight boosts route score up to +30; lower weight penalizes down to -30.',
          },
          nodeId: { type: 'string', description: 'Optional bound node id filter.' },
          adapterId: { type: 'string', description: 'Optional adapter id filter.' },
          note: { type: 'string', description: 'Optional note describing why this route is pooled.' },
          entries: {
            type: 'array',
            description: 'Full list of entries when action="set".',
            items: {
              type: 'object',
              required: ['modelId'],
              properties: {
                credentialId: { type: 'string' },
                harnessId: { type: 'string' },
                modelId: { type: 'string' },
                enabled: { type: 'boolean' },
                weight: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 100,
                  default: 50,
                  description: 'Real-time dispatch quota weight (0-100, default 50).',
                },
                nodeId: { type: 'string' },
                adapterId: { type: 'string' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
];

const COMMANDER_GOAL_TOOLS: Tool[] = [
  {
    name: 'goal_get_active',
    description:
      'Single-call snapshot of the project active Goal(s): a project may run several Goals in parallel, so the response carries `activeGoals` (all non-terminal Goals, most recently updated first) alongside the backwards-compatible `goal` field (the most recently updated active Goal). Each Goal includes status, objective, phases, todos, acceptance criteria, usage/progress summary, plus `operators` — the live Operator sessions serving this Goal (id, title, status, nodeId, harnessId, modelId, branch, updatedAt, truncated summary) — and `operatorCounts` { total, running, done, failed }. The full planMd is already injected into the system prompt, so the default response is lightweight (`planIncluded: false`, planMd omitted, `planChars` reports its size); pass `includePlan: true` only when the plan was modified outside the Goal ledger and must be re-read. Foreground Commander: answer progress/status questions directly from this output — never run shell commands (git status/log, ls, cat) or ad-hoc file reads to inspect Goal progress. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        includePlan: {
          type: 'boolean',
          description:
            'Optional, default false: omit the long planMd (already in the system prompt) and keep the response lightweight. Set true only when you must re-read a plan changed outside the Goal ledger.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'goal_draft',
    description:
      'Draft a structured Goal contract from a converged user request. Prefer passing the structured fields directly — title/objective (clear completion definition), nonGoals (red-line constraints), assumptions, planMd, phases, and criteria where each criterion binds to its phase via 1-based `phaseSeq` (or `phaseId`) with a concrete verification method (command/kind). `prompt` may be given alone to derive a deterministic default blueprint. Guardrails (concurrency/timeout/cost) are managed by system defaults and need not be provided. Calling this tool immediately creates (or, when the project already has a `draft` Goal, updates in place) the project-level persisted `draft` long-running Goal and pushes a `goal.updated` broadcast, so it shows up right away in the top-right floating Goal card for the user to confirm and start. It does NOT start background execution. A project may hold several active Goals at once, so drafting never conflicts with an already running Goal; pass `goalId` to update a specific still-`draft` Goal in place, otherwise the existing project `draft` Goal is updated in place (or a new draft is created when none exists).',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        goalId: {
          type: 'string',
          description:
            'Optional id of an existing still-`draft` Goal to update in place; omit to update the project draft Goal (or create one when none exists).',
        },
        prompt: {
          type: 'string',
          description: 'The user request / converged goal description to turn into a structured Goal contract.',
        },
        baseBranch: {
          type: 'string',
          description: 'Optional base branch for the Goal; defaults to the project default branch.',
        },
        baseRepoId: {
          type: 'string',
          description:
            'Optional target sub-repo ID for multi-git workspaces (required when drafting a Goal in a multi-git workspace).',
        },
        title: { type: 'string', description: 'Optional Goal title; overrides the derived title.' },
        objective: { type: 'string', description: 'Optional Goal objective / completion definition.' },
        nonGoals: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional red-line constraints / explicitly out-of-scope items.',
        },
        assumptions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional key assumptions to verify.',
        },
        planMd: { type: 'string', description: 'Optional Markdown plan (task split, waves, file boundaries, risks).' },
        phases: {
          type: 'array',
          description: 'Optional ordered phases (2-5 recommended); each has title, objective, gateType (auto|manual).',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              objective: { type: 'string' },
              gateType: { type: 'string', enum: ['auto', 'manual'] },
            },
          },
        },
        criteria: {
          type: 'array',
          description:
            'Optional acceptance criteria; bind each to a phase via `phaseSeq` (1-based ordinal of phases) or `phaseId`; omit both for overall criteria. `kind` defaults to `agent` (Agent-judged verification); `command`/`artifact`/`manual` remain supported.',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              id: { type: 'string' },
              phaseId: {
                type: 'string',
                description: 'Explicit phase id to bind the criterion to (null/omitted = overall).',
              },
              phaseSeq: { type: 'integer', description: '1-based phase ordinal (e.g. 1 = first phase) to bind the criterion to.' },
              title: { type: 'string' },
              kind: {
                type: 'string',
                enum: ['agent', 'command', 'artifact', 'manual'],
                description: 'Optional verification kind; defaults to `agent` (Agent judges the criterion itself).',
              },
              command: { type: 'string', description: 'Optional shell command, used with kind="command".' },
              required: { type: 'boolean' },
              referenceIds: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Optional ids of the Goal-level `references` this criterion must be judged against.',
              },
            },
          },
        },
        references: {
          type: 'array',
          description:
            'Optional Goal-level reference artifacts (design docs, screenshots, specs) the Runner and criteria are judged against; each ref carries a stable id, a title, and an absolute or Goal-relative path.',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              id: { type: 'string', description: 'Optional stable id; criteria bind to it via `referenceIds` (assigned automatically when omitted).' },
              kind: {
                type: 'string',
                enum: ['image', 'html', 'document', 'other'],
                description: 'Optional artifact kind; inferred from the file suffix when omitted.',
              },
              title: { type: 'string', description: 'Optional short human-readable reference title.' },
              path: { type: 'string', description: 'Path of the reference artifact.' },
              note: { type: 'string', description: 'Optional note on what this reference pins down.' },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_control',
    description:
      'Control the active Goal lifecycle: start a drafted Goal, pause, resume, abort, approve a manual phase gate, merge a ready Goal into its base branch, append a note, extend the duration guardrail at any time (extend_duration), or take the Goal over and drive it yourself (takeover). Only call start (launch a draft) or merge (land the integration branch) after the user explicitly confirms in conversation.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the active Goal.' },
        action: {
          type: 'string',
          enum: [
            'start',
            'pause',
            'resume',
            'abort',
            'approve_gate',
            'merge',
            'append_note',
            'extend_duration',
            'takeover',
          ],
          description: 'Lifecycle action to perform on the Goal.',
        },
        note: { type: 'string', description: 'Optional note, required when action="append_note".' },
        phaseId: { type: 'string', description: 'Optional phase id, used with action="approve_gate".' },
        extraMinutes: {
          type: 'number',
          description:
            'extend_duration only: minutes to add to the duration guardrail (default 360). Ignored by other actions.',
        },
        maxDurationMinutes: {
          type: 'number',
          minimum: 720,
          description:
            'extend_duration only: absolute new duration guardrail in minutes (never below the 720-minute floor).',
        },
        wakeup: {
          type: 'boolean',
          description:
            'extend_duration / takeover only: false extends or takes over without waking a paused / waiting Goal.',
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'goal_list',
    description:
      'List the current project long-running Goals with status, title, objective, phase/criteria progress, and timestamps (most recent first). Use this to answer conversational questions about Goal history and prior work instead of asking the user to open the UI history panel. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Optional maximum number of Goals to return (default 10, max 50).',
        },
        includeActive: {
          type: 'boolean',
          description:
            'Optional flag to include the currently active (non-archived) Goal in the list (default true).',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'goal_get_report',
    description:
      'Read the illustrated Markdown process report and metadata for a Goal: phase/todo timeline, acceptance criteria results, evidence references, and usage summary. Omit goalId to read the currently active or most recent Goal report. Read-only; use it to report Goal progress or trace the full execution history.',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: {
          type: 'string',
          description: 'Optional Goal id; omit to read the active or most recent Goal report.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const GOAL_RUNNER_GOAL_TOOLS: Tool[] = [
  {
    name: 'goal_get_state',
    description:
      'Single-call snapshot of the authoritative Goal ledger for this runner: contract, status, phases, todos, acceptance criteria, usage summary, plus `operators` — the live Operator sessions serving this Goal (id, title, status, nodeId, harnessId, modelId, branch, updatedAt, truncated summary) — and `operatorCounts` { total, running, done, failed }. The full planMd is already injected into the system prompt, so the default response is lightweight (`planIncluded: false`, planMd omitted, `planChars` reports its size); pass `includePlan: true` only when the plan was modified outside this runner and must be re-read. Use this state (instead of shell commands or ad-hoc file reads) to check progress before planning, verifying, or completing.',
    inputSchema: {
      type: 'object',
      properties: {
        includePlan: {
          type: 'boolean',
          description:
            'Optional, default false: omit the long planMd (already in the system prompt) and keep the response lightweight. Set true only when you must re-read a plan changed outside this runner.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'goal_update_plan',
    description:
      'Update the Goal execution plan (planMd and/or phase plan). Cannot modify acceptance criteria, guardrails, or merge policy; criteria changes require human control. Pass `goalId` to target a specific Goal of this project (Commander); omit to use the current Goal.',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the current Goal (Runner) or the active Goal (Commander).' },
        planMd: { type: 'string', description: 'Optional Markdown execution plan to replace the current plan.' },
        phases: {
          type: 'array',
          description: 'Optional ordered phase definitions/updates for the Goal plan.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing phase id when updating a phase.' },
              title: { type: 'string', description: 'Short phase title.' },
              objective: { type: 'string', description: 'What this phase must achieve.' },
              status: {
                type: 'string',
                enum: ['pending', 'running', 'waiting_gate', 'done', 'skipped'],
                description: 'Optional phase status.',
              },
              gateType: {
                type: 'string',
                enum: ['auto', 'manual'],
                description: 'Whether the phase closes automatically or waits for a human gate.',
              },
              summary: { type: 'string', description: 'Optional phase outcome summary.' },
              seq: { type: 'number', description: 'Optional ordering index.' },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_upsert_todo',
    description:
      'Create or update a Goal todo item, including its phase, status, assigned Operator session, and result summary. Pass `goalId` to target a specific Goal of this project (Commander); omit to use the current Goal.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the current Goal (Runner) or the active Goal (Commander).' },
        id: { type: 'string', description: 'Optional existing todo id; omit to create a new todo.' },
        phaseId: { type: 'string', description: 'Optional phase id this todo belongs to.' },
        title: { type: 'string', description: 'Short actionable todo title.' },
        detail: { type: 'string', description: 'Optional details or file boundaries for the todo.' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'blocked', 'done', 'skipped'],
          description: 'Optional todo status.',
        },
        operatorSessionId: { type: 'string', description: 'Optional Operator session handling this todo.' },
        resultSummary: { type: 'string', description: 'Optional result or evidence summary.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_record_criterion_result',
    description:
      'Record verification status, evidence, and a free-form verification summary for an existing acceptance criterion. Can only set status/evidence/summary; it cannot add, delete, rename, or alter a criterion definition, command, or required flag. For kind="agent" criteria, use `summary` to explain how you verified it and the concrete evidence you relied on.',
    inputSchema: {
      type: 'object',
      required: ['criterionId', 'status'],
      properties: {
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the current Goal (Runner) or the active Goal (Commander).' },
        criterionId: { type: 'string', description: 'Existing acceptance criterion id.' },
        status: {
          type: 'string',
          enum: ['pending', 'passed', 'failed'],
          description: 'Observed verification result for the criterion.',
        },
        summary: {
          type: 'string',
          description: 'Optional free-form verification summary: how the criterion was verified and the concrete evidence relied on.',
        },
        outputExcerpt: { type: 'string', description: 'Optional concise command/test output excerpt.' },
        evidenceContent: { type: 'string', description: 'Optional evidence file content to persist.' },
        evidenceFileName: { type: 'string', description: 'Optional file name for the stored evidence.' },
        evidenceArtifacts: {
          type: 'array',
          description:
            'Optional structured evidence artifacts backing this result (screenshots, logs, reports), stored as Goal references so the criterion links to the exact files you inspected.',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              id: { type: 'string', description: 'Optional stable id for the artifact.' },
              kind: {
                type: 'string',
                enum: ['image', 'html', 'document', 'other'],
                description: 'Optional artifact kind; inferred from the file suffix when omitted.',
              },
              title: { type: 'string', description: 'Optional short human-readable artifact title.' },
              path: { type: 'string', description: 'Path of the evidence artifact.' },
              note: { type: 'string', description: 'Optional note on what this artifact shows.' },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_write_report',
    description:
      'Persist the free-form Markdown report of the long-running Goal through this MCP tool: the control plane stores it server-side and renders it in the Goal report view. No fixed structure is prescribed — just cover the core points of what was done, how it was verified, and any remaining risks. Always write via this tool: never create or edit the report file manually with shell commands or file-write tools, and do not assume any fixed report path.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the current Goal (Runner) or the active Goal (Commander).' },
        content: {
          type: 'string',
          description: 'Non-empty Markdown report content for the Goal (free-form; cover the core points).',
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_verify_criterion',
    description:
      'Server-side direct command verification: the control plane runs the `command` of an existing command-type acceptance criterion inside the Goal integration worktree, persists the raw evidence log, records the pass/fail status, and advances the phase automatically when the auto gate is satisfied. Prefer this over dispatching an Operator just to run a single shell command.',
    inputSchema: {
      type: 'object',
      required: ['criterionId'],
      properties: {
        criterionId: { type: 'string', description: 'Existing command-type acceptance criterion id.' },
        goalId: { type: 'string', description: 'Optional Goal id; defaults to the active Goal.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_request_human_decision',
    description:
      'Pause the Goal and escalate a clear decision to the human when assumptions conflict, a manual gate is reached, guards are hit, or requirements are ambiguous.',
    inputSchema: {
      type: 'object',
      required: ['reason', 'summary'],
      properties: {
        reason: { type: 'string', description: 'Short reason code or explanation for escalation.' },
        summary: { type: 'string', description: 'One-paragraph decision summary with impact and tradeoffs.' },
        options: {
          type: 'array',
          description: 'Optional concise decision options for the human.',
          items: { type: 'string' },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'goal_complete',
    description:
      'Request Goal completion with a concise summary. The server enforces that every required acceptance criterion is passed; a 409 response returns the exact failed criteria list.',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string', description: 'Concise completion summary with verification evidence.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

const GOAL_RUNNER_OPERATOR_TOOL_NAMES = new Set([
  'list_nodes_and_capabilities',
  'dispatch_operator',
  'send_to_operator',
  'inspect_operator',
  'merge_operator_branch',
  'stop_operator',
]);

const GLOBAL_OPERATOR_TOOL_NAMES = new Set([
  'list_nodes_and_capabilities',
  'dispatch_operator',
  'send_to_operator',
  'inspect_operator',
  'stop_operator',
  'routing_policy',
]);

/**
 * Pelican Assistant (global-chat) tool set: project collaboration tools plus
 * the 5 general Operator orchestration tools. Deliberately NEVER exposes
 * `merge_operator_branch` — general tasks run in isolated task directories
 * without Git branches.
 */
const GLOBAL_TOOLS: Tool[] = [
  {
    name: 'list_projects_metadata',
    description:
      'List registered projects with lightweight metadata (id, name, repoPath, defaultBranch, auto-extracted summary, aliases, activeOperators, commanderStatus, memorySummary). Use it to decide whether a scattered task precisely belongs to a specific project. Do NOT dispatch solely from this listing — always confirm with the user first.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'inspect_project_commander',
    description:
      'Read-only view of a specific project Commander: current status, in-flight Operators summary, and its most recent compact user/assistant messages. Use it for two-way follow-up communication before deciding whether to transfer or report status.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', description: 'Target project id (never __global__).' },
        recentMessages: {
          type: 'number',
          description: 'Optional number of recent messages to include (0-10, default 5).',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dispatch_to_project_commander',
    description:
      'Hand a task off to a specific project Commander session. ONLY call after you have told the user the target project name and the exact content being transferred AND the user explicitly agreed. Pass userConfirmed: true to confirm; the server hard-rejects unconfirmed dispatches.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'prompt', 'userConfirmed'],
      properties: {
        projectId: { type: 'string', description: 'Target project id (never __global__).' },
        prompt: { type: 'string', description: 'The content/task to transfer to the project Commander.' },
        userConfirmed: {
          type: 'boolean',
          description: 'Set true only after the user explicitly agreed to this dispatch.',
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  ...COMMANDER_TOOLS.filter((tool) => GLOBAL_OPERATOR_TOOL_NAMES.has(tool.name)),
];

/**
 * Ledger-writing Goal tools the foreground Commander may also call, so it can
 * modify and optimise any Goal of its own project at any time (e.g. after
 * `takeover`). `goal_draft` / `goal_control` stay Commander-only and the
 * Runner-only escalation / completion tools are never shared.
 */
const COMMANDER_SHARED_GOAL_TOOL_NAMES = new Set([
  'goal_update_plan',
  'goal_upsert_todo',
  'goal_record_criterion_result',
  'goal_verify_criterion',
  'goal_write_report',
]);

export function getToolsForMcpRole(role: string = 'commander'): Tool[] {
  const resolvedRole = resolveMcpRole(role);
  if (resolvedRole === 'global') return GLOBAL_TOOLS;
  if (resolvedRole === 'goal_runner') {
    return [
      ...COMMANDER_TOOLS.filter((tool) => GOAL_RUNNER_OPERATOR_TOOL_NAMES.has(tool.name)),
      ...GOAL_RUNNER_GOAL_TOOLS,
    ];
  }
  return [
    ...COMMANDER_TOOLS,
    ...COMMANDER_GOAL_TOOLS,
    ...GOAL_RUNNER_GOAL_TOOLS.filter((tool) => COMMANDER_SHARED_GOAL_TOOL_NAMES.has(tool.name)),
  ];
}

export const buildMcpToolDefinitions = getToolsForMcpRole;

/**
 * Payload copy that carries `goalId` only when the caller explicitly passed a
 * non-empty one; omitting it lets the server fall back to the session's own
 * Goal (Runner) or the project's active Goal (Commander).
 */
function withExplicitGoalId(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  const goalId = typeof payload.goalId === 'string' ? payload.goalId.trim() : '';
  if (goalId) next.goalId = goalId;
  else delete next.goalId;
  return next;
}

function buildPostRequest(
  pathSuffix: string,
  payload: Record<string, unknown>,
  config: McpBridgeConfig,
): McpToolRequest {
  return {
    method: 'POST',
    path: `${INTERNAL_MCP_PREFIX}${pathSuffix}`,
    body: {
      projectId: config.projectId,
      ...payload,
      commanderSessionId: config.commanderSessionId,
    },
  };
}

function buildGoalStateRequest(config: McpBridgeConfig): McpToolRequest {
  return {
    method: 'GET',
    path: `${INTERNAL_MCP_PREFIX}/goal/state`,
    query: { commanderSessionId: config.commanderSessionId },
  };
}

function buildGoalListRequest(
  payload: Record<string, unknown>,
  config: McpBridgeConfig,
): McpToolRequest {
  const rawLimit = payload.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? String(rawLimit) : undefined;
  const includeActive =
    typeof payload.includeActive === 'boolean' ? String(payload.includeActive) : undefined;
  return {
    method: 'GET',
    path: `${INTERNAL_MCP_PREFIX}/goal/list`,
    query: {
      commanderSessionId: config.commanderSessionId,
      limit,
      includeActive,
    },
  };
}

function buildGoalReportRequest(
  payload: Record<string, unknown>,
  config: McpBridgeConfig,
): McpToolRequest {
  const requestedGoalId = typeof payload.goalId === 'string' ? payload.goalId.trim() : '';
  return {
    method: 'GET',
    path: `${INTERNAL_MCP_PREFIX}/goal/report`,
    query: {
      commanderSessionId: config.commanderSessionId,
      goalId: requestedGoalId || undefined,
    },
  };
}

export function buildMcpToolRequest(
  role: McpBridgeRole,
  toolName: string,
  payload: Record<string, unknown>,
  config: McpBridgeConfig,
): McpToolRequest {
  const resolvedRole = resolveMcpRole(role);
  if (!getToolsForMcpRole(resolvedRole).some((tool) => tool.name === toolName)) {
    throw new Error(`Tool ${toolName} is not available for MCP role ${resolvedRole}.`);
  }

  switch (toolName) {
    case 'list_nodes_and_capabilities':
      return buildPostRequest('/capabilities', { includeOffline: payload.includeOffline === true }, config);
    case 'dispatch_operator': {
      const dispatchPayload = withExplicitGoalId(payload);
      if (payload.repoId !== undefined) dispatchPayload.repoId = payload.repoId;
      if (payload.writeAccess !== undefined) dispatchPayload.writeAccess = payload.writeAccess;
      return buildPostRequest('/dispatch-operator', dispatchPayload, config);
    }
    case 'send_to_operator': {
      const sendPayload = { ...payload };
      if (sendPayload.modelId === undefined || sendPayload.modelId === null || sendPayload.modelId === '') {
        delete sendPayload.modelId;
      }
      return buildPostRequest('/send-to-operator', sendPayload, config);
    }
    case 'inspect_operator':
      return buildPostRequest('/inspect-operator', payload, config);
    case 'merge_operator_branch':
      return buildPostRequest('/merge-operator', payload, config);
    case 'stop_operator':
      return buildPostRequest('/stop-operator', payload, config);
    case 'routing_policy': {
      const { action } = payload;
      if (action === 'get') {
        return { method: 'GET', path: `${INTERNAL_MCP_PREFIX}/routing-policy`, query: {} };
      }
      if (action === 'set') {
        if (typeof payload.content !== 'string') {
          throw new Error('routing_policy: action="set" requires a string "content" argument.');
        }
        return buildPostRequest(
          '/routing-policy',
          {
            content: payload.content,
            reason: typeof payload.reason === 'string' ? payload.reason : undefined,
            updatedBy: resolvedRole === 'global' ? 'pelican' : 'commander',
          },
          config,
        );
      }
      throw new Error(
        `routing_policy: unknown action ${JSON.stringify(action)}; expected "get" or "set".`,
      );
    }
    case 'operator_pool':
      return buildPostRequest('/operator-pool', payload, config);
    case 'list_projects_metadata':
      return buildPostRequest('/list-projects-metadata', payload, config);
    case 'inspect_project_commander': {
      const projectId =
        typeof payload.projectId === 'string' && payload.projectId.trim()
          ? payload.projectId.trim()
          : config.projectId;
      return {
        method: 'GET',
        path: `${INTERNAL_MCP_PREFIX}/inspect-project-commander`,
        query: {
          projectId,
          recentMessages:
            typeof payload.recentMessages === 'number' && Number.isFinite(payload.recentMessages)
              ? String(payload.recentMessages)
              : undefined,
        },
      };
    }
    case 'dispatch_to_project_commander': {
      const dispatchPayload = { ...payload };
      const hasPrompt = typeof payload.prompt === 'string' && payload.prompt.trim().length > 0;
      if (!hasPrompt && typeof payload.message === 'string' && payload.message.trim().length > 0) {
        dispatchPayload.prompt = payload.message;
      }
      return buildPostRequest('/dispatch-to-project-commander', dispatchPayload, config);
    }
    case 'goal_get_active':
    case 'goal_get_state':
      return buildGoalStateRequest(config);
    case 'goal_draft': {
      const draftPayload = { ...payload };
      if (payload.baseRepoId !== undefined) draftPayload.baseRepoId = payload.baseRepoId;
      return buildPostRequest('/goal/draft', draftPayload, config);
    }
    case 'goal_control':
      return buildPostRequest('/goal/control', payload, config);
    case 'goal_update_plan':
      return buildPostRequest('/goal/update-plan', withExplicitGoalId(payload), config);
    case 'goal_upsert_todo':
      return buildPostRequest('/goal/upsert-todo', withExplicitGoalId(payload), config);
    case 'goal_record_criterion_result':
      return buildPostRequest('/goal/record-criterion', withExplicitGoalId(payload), config);
    case 'goal_write_report': {
      const content = typeof payload.content === 'string' ? payload.content.trim() : '';
      if (!content) {
        throw new Error('goal_write_report requires a non-empty `content` Markdown report');
      }
      return buildPostRequest('/goal/write-report', { ...withExplicitGoalId(payload), content }, config);
    }
    case 'goal_request_human_decision':
      return buildPostRequest('/goal/request-human', payload, config);
    case 'goal_list':
      return buildGoalListRequest(payload, config);
    case 'goal_get_report':
      return buildGoalReportRequest(payload, config);
    case 'goal_verify_criterion':
      return buildPostRequest('/goal/verify-criterion', withExplicitGoalId(payload), config);
    case 'goal_complete':
      return buildPostRequest('/goal/complete', payload, config);
    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

export async function executeMcpToolRequest(
  config: McpBridgeConfig,
  request: McpToolRequest,
): Promise<unknown> {
  let response: Response;

  if (request.method === 'GET') {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(request.query)) {
      if (value !== undefined) params.set(key, value);
    }
    const qs = params.toString();
    const pathAndQuery = qs ? `${request.path}?${qs}` : request.path;
    response = await fetchWithRuntimeReconnect(config, 'GET', pathAndQuery);
  } else {
    response = await fetchWithRuntimeReconnect(config, 'POST', request.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body),
    });
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(formatControlPlaneError(response.status, text));
  }
  if (!text.trim()) return null;
  return JSON.parse(text);
}

/* ==================== LIGHTWEIGHT GOAL STATE VIEW ==================== */

/** Goal state tools that ship a lightweight snapshot plus live Goal Operators. */
const GOAL_STATE_TOOL_NAMES = new Set(['goal_get_state', 'goal_get_active']);
/** Cap on inline Operators per Goal state response (keeps the tool payload small). */
const GOAL_OPERATOR_LIST_LIMIT = 20;
/** Hard cap for each Operator `summary` inside the Goal state payload. */
const GOAL_OPERATOR_SUMMARY_LIMIT = 160;
const GOAL_PLAN_OMITTED_NOTE =
  'planMd 已随系统提示词注入当前上下文，因此默认省略；仅当方案被外部修改、需要重新读取时才传 includePlan: true。';

export interface GoalOperatorSummary {
  id: string;
  title: string;
  status: string;
  nodeId: string;
  harnessId: string;
  modelId: string;
  branch: string;
  updatedAt: string;
  summary: string;
}

export interface GoalOperatorCounts {
  total: number;
  running: number;
  done: number;
  failed: number;
}

function isGoalStateTool(toolName: string): boolean {
  return GOAL_STATE_TOOL_NAMES.has(toolName);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

/** One-line, length-bounded Operator summary for the Goal state payload. */
function clipOperatorSummary(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= GOAL_OPERATOR_SUMMARY_LIMIT) return normalized;
  return `${normalized.slice(0, GOAL_OPERATOR_SUMMARY_LIMIT - 1).trimEnd()}…`;
}

/** Active Operators surface first; within a bucket, most recently updated wins. */
function operatorPriorityRank(status: string): number {
  if (status === 'running') return 0;
  if (status === 'queued' || status === 'waiting_approval') return 1;
  return 2;
}

/**
 * Project the project-session list onto the Operators that serve `goalId`:
 * active (running/queued/waiting_approval) first, then newest `updatedAt`,
 * capped at GOAL_OPERATOR_LIST_LIMIT entries with bounded summaries.
 */
export function summarizeGoalOperators(
  sessions: unknown,
  goalId: string,
): { operators: GoalOperatorSummary[]; operatorCounts: GoalOperatorCounts } {
  const operatorCounts: GoalOperatorCounts = { total: 0, running: 0, done: 0, failed: 0 };
  if (!goalId) return { operators: [], operatorCounts };

  const scoped: GoalOperatorSummary[] = [];
  for (const entry of Array.isArray(sessions) ? sessions : []) {
    if (!isPlainRecord(entry)) continue;
    if (entry.role !== 'operator') continue;
    if (asText(entry.goalId) !== goalId) continue;
    const status = asText(entry.status);
    operatorCounts.total += 1;
    if (status === 'running') operatorCounts.running += 1;
    else if (status === 'done' || status === 'merged') operatorCounts.done += 1;
    else if (status === 'failed') operatorCounts.failed += 1;
    scoped.push({
      id: asText(entry.id),
      title: asText(entry.title),
      status,
      nodeId: asText(entry.nodeId),
      harnessId: asText(entry.harnessId),
      modelId: asText(entry.modelId),
      branch: asText(entry.branch),
      updatedAt: asText(entry.updatedAt),
      summary: clipOperatorSummary(asText(entry.summary)),
    });
  }

  scoped.sort((a, b) => {
    const rankDelta = operatorPriorityRank(a.status) - operatorPriorityRank(b.status);
    if (rankDelta !== 0) return rankDelta;
    if (a.updatedAt === b.updatedAt) return 0;
    return a.updatedAt < b.updatedAt ? 1 : -1;
  });

  return { operators: scoped.slice(0, GOAL_OPERATOR_LIST_LIMIT), operatorCounts };
}

/** Best-effort read of the project session list (never fails the Goal tool call). */
async function fetchProjectSessionsForGoal(
  config: McpBridgeConfig,
  projectId: string,
): Promise<unknown> {
  try {
    const pathAndQuery = `/api/projects/${encodeURIComponent(projectId)}/sessions`;
    const response = await fetchWithRuntimeReconnect(config, 'GET', pathAndQuery);
    if (!response.ok) return [];
    const text = await response.text();
    if (!text.trim()) return [];
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (isPlainRecord(parsed) && Array.isArray(parsed.sessions)) return parsed.sessions;
    return [];
  } catch {
    return [];
  }
}

/**
 * Shape the control plane Goal state into the lightweight MCP payload:
 * planMd is stripped unless `includePlan`, and the Goal's live Operators are
 * embedded so neither Commander nor Goal Runner needs shell commands to see progress.
 */
export function buildGoalStateToolPayload(
  raw: unknown,
  options: { includePlan: boolean; sessions: unknown },
): Record<string, unknown> {
  const record = isPlainRecord(raw) ? raw : {};
  const goalRecord = isPlainRecord(record.goal) ? record.goal : null;
  const includePlan = options.includePlan === true;
  const goalKey = goalRecord ? asText(goalRecord.id) : '';
  const { operators, operatorCounts } = summarizeGoalOperators(options.sessions, goalKey);

  let goal: Record<string, unknown> | null = null;
  let planChars: number | undefined;
  if (goalRecord) {
    goal = { ...goalRecord };
    const planMd = asText(goalRecord.planMd);
    if (planMd.length > 0) planChars = planMd.length;
    if (!includePlan) delete goal.planMd;
  }

  const payload: Record<string, unknown> = {
    ...record,
    goal,
    planIncluded: Boolean(goalRecord) && includePlan,
  };
  if (planChars !== undefined) payload.planChars = planChars;
  if (!includePlan && planChars !== undefined) payload.planNote = GOAL_PLAN_OMITTED_NOTE;
  payload.operators = operators;
  payload.operatorCounts = operatorCounts;
  return payload;
}

async function executeGoalStateToolCall(
  config: McpBridgeConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const request = buildMcpToolRequest(config.role, toolName, args, config);
  const raw = await executeMcpToolRequest(config, request);
  const record = isPlainRecord(raw) ? raw : {};
  const goalRecord = isPlainRecord(record.goal) ? record.goal : null;
  const goalId = goalRecord ? asText(goalRecord.id) : '';
  const projectId = asText(record.projectId) || config.projectId;
  const sessions =
    goalId && projectId ? await fetchProjectSessionsForGoal(config, projectId) : [];
  const payload = buildGoalStateToolPayload(raw, {
    includePlan: args.includePlan === true,
    sessions,
  });
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export async function executeMcpToolCall(
  config: McpBridgeConfig,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  try {
    if (isGoalStateTool(toolName)) {
      return await executeGoalStateToolCall(config, toolName, args);
    }
    const request = buildMcpToolRequest(config.role, toolName, args, config);
    const result = await executeMcpToolRequest(config, request);
    const serialized = JSON.stringify(result);
    return {
      content: [{ type: 'text', text: serialized ?? 'null' }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
}

export function createMcpBridgeServer(config: McpBridgeConfig = resolveMcpBridgeConfig()): Server {
  const server = new Server(
    { name: 'super-agent-orchestrator', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getToolsForMcpRole(config.role),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const payload = (request.params.arguments ?? {}) as Record<string, unknown>;
    return executeMcpToolCall(config, request.params.name, payload);
  });

  return server;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (pathToFileURL(realpathSync(entry)).href === import.meta.url) return true;
  } catch {
    // Fall back to the unresolved path comparison below.
  }
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const server = createMcpBridgeServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
