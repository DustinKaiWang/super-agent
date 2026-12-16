import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const API_URL = process.env.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310';
const PROJECT_ID = process.env.SUPER_AGENT_PROJECT_ID || '';
const COMMANDER_ID = process.env.SUPER_AGENT_COMMANDER_ID || '';
const MCP_ROLE = process.env.SUPER_AGENT_MCP_ROLE || 'commander';
const IS_GLOBAL_ROLE = MCP_ROLE === 'global';

async function callControlPlane(path: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${API_URL}/api/internal/mcp${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId: PROJECT_ID,
      commanderSessionId: COMMANDER_ID,
      ...body,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Control Plane error (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function callControlPlaneGet(
  path: string,
  params: Record<string, string | undefined>,
): Promise<unknown> {
  const url = new URL(`${API_URL}/api/internal/mcp${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Control Plane error (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

const server = new Server(
  { name: 'super-agent-orchestrator', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

const COMMANDER_TOOLS = [
  {
    name: 'list_nodes_and_capabilities',
      description:
        "List execution Nodes (OS, host/docker runtime, live CPU/RAM/Disk/GPU, activeOperators, enabled flag, routing notes) and currently enabled Harnesses & Models with aggregated availability (available / unavailable + reason). Also returns `recommendedRoutes`: the top-10 scored node+harness+model routes with score/status/tier/reasons/lastError, and `activeOperatorsSummary`: the current project's in-flight Operators (up to 10, with any patrol warning). Offline nodes are hidden by default; only enabled online nodes are listed in availableOnNodes. Always call this before dispatching Operators.",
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
          prompt: { type: 'string', description: 'Clear task specification, scope, and acceptance criteria.' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'send_to_operator',
      description: 'Send follow-up instructions or code review feedback to an existing Operator (reusing its native session).',
      inputSchema: {
        type: 'object',
        required: ['operatorId', 'prompt'],
        properties: {
          operatorId: { type: 'string' },
          prompt: { type: 'string' },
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
        'Read or update the global model & harness routing policy injected into Commander and Pelican prompts. Always call action="get" before action="set" to merge incrementally; only update after a benchmark or explicit user request. Previous content is auto-snapshotted for one-click revert.',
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
];

const ROUTING_POLICY_PATH = '/routing-policy';

async function handleRoutingPolicy(
  payload: Record<string, unknown>,
  updatedBy: 'pelican' | 'commander',
): Promise<unknown> {
  const { action } = payload;
  if (action === 'get') {
    return callControlPlaneGet(ROUTING_POLICY_PATH, {});
  }
  if (action === 'set') {
    if (typeof payload.content !== 'string') {
      throw new Error('routing_policy: action="set" requires a string "content" argument.');
    }
    return callControlPlane(ROUTING_POLICY_PATH, {
      content: payload.content,
      reason: typeof payload.reason === 'string' ? payload.reason : undefined,
      updatedBy,
    });
  }
  throw new Error(`routing_policy: unknown action ${JSON.stringify(action)}; expected "get" or "set".`);
}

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
const GLOBAL_TOOLS = [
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

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: IS_GLOBAL_ROLE ? GLOBAL_TOOLS : COMMANDER_TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const payload = (args ?? {}) as Record<string, unknown>;

  try {
    let result: unknown;
    if (IS_GLOBAL_ROLE) {
      switch (name) {
        case 'list_projects_metadata':
          result = await callControlPlane('/list-projects-metadata', payload);
          break;
        case 'inspect_project_commander':
          result = await callControlPlaneGet('/inspect-project-commander', {
            projectId:
              typeof payload.projectId === 'string' && payload.projectId.trim()
                ? payload.projectId.trim()
                : PROJECT_ID,
            recentMessages:
              typeof payload.recentMessages === 'number' && Number.isFinite(payload.recentMessages)
                ? String(payload.recentMessages)
                : undefined,
          });
          break;
        case 'dispatch_to_project_commander': {
          const dispatchPayload = { ...payload };
          const hasPrompt = typeof payload.prompt === 'string' && payload.prompt.trim().length > 0;
          if (!hasPrompt && typeof payload.message === 'string' && payload.message.trim().length > 0) {
            dispatchPayload.prompt = payload.message;
          }
          result = await callControlPlane('/dispatch-to-project-commander', dispatchPayload);
          break;
        }
        case 'list_nodes_and_capabilities':
          result = await callControlPlane('/capabilities', {
            includeOffline: payload.includeOffline === true,
          });
          break;
        case 'dispatch_operator':
          result = await callControlPlane('/dispatch-operator', payload);
          break;
        case 'send_to_operator':
          result = await callControlPlane('/send-to-operator', payload);
          break;
        case 'inspect_operator':
          result = await callControlPlane('/inspect-operator', payload);
          break;
        case 'stop_operator':
          result = await callControlPlane('/stop-operator', payload);
          break;
        case 'routing_policy':
          result = await handleRoutingPolicy(payload, 'pelican');
          break;
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }
    switch (name) {
      case 'list_nodes_and_capabilities':
        result = await callControlPlane('/capabilities', {
          includeOffline: payload.includeOffline === true,
        });
        break;
      case 'dispatch_operator':
        result = await callControlPlane('/dispatch-operator', payload);
        break;
      case 'send_to_operator':
        result = await callControlPlane('/send-to-operator', payload);
        break;
      case 'inspect_operator':
        result = await callControlPlane('/inspect-operator', payload);
        break;
      case 'merge_operator_branch':
        result = await callControlPlane('/merge-operator', payload);
        break;
      case 'stop_operator':
        result = await callControlPlane('/stop-operator', payload);
        break;
      case 'routing_policy':
        result = await handleRoutingPolicy(payload, 'commander');
        break;
      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
