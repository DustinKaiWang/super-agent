import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildMcpToolRequest,
  executeMcpToolCall,
  formatMcpFetchError,
  getToolsForMcpRole,
  resolveMcpBridgeConfig,
  type McpBridgeConfig,
  type McpBridgeRole,
} from '../src/mcp-bridge.js';

interface CapturedRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  body: Record<string, unknown> | undefined;
}

async function startMockControlPlane(
  onRequest?: (request: CapturedRequest, response: http.ServerResponse) => void,
): Promise<{
  apiUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const captured: CapturedRequest = {
        method: request.method ?? 'GET',
        pathname: url.pathname,
        searchParams: url.searchParams,
        body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
      };
      requests.push(captured);
      if (onRequest) {
        onRequest(captured, response);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Mock control plane failed to bind');
  }

  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('MCP config resolves role defaults, goal_runner, global aliases, and env names', () => {
  assert.equal(resolveMcpBridgeConfig({}).role, 'commander');
  assert.equal(resolveMcpBridgeConfig({}).apiUrl, 'http://127.0.0.1:4310');

  const runner = resolveMcpBridgeConfig({
    SUPER_AGENT_API_BASE: 'http://127.0.0.1:5555/',
    SUPER_AGENT_PROJECT_ID: 'proj-env',
    SUPER_AGENT_COMMANDER_SESSION_ID: 'cmd-session-env',
    SUPER_AGENT_MCP_ROLE: 'goal_runner',
  });
  assert.deepEqual(runner, {
    apiUrl: 'http://127.0.0.1:5555',
    projectId: 'proj-env',
    commanderSessionId: 'cmd-session-env',
    role: 'goal_runner',
  });

  const legacyGlobal = resolveMcpBridgeConfig({
    SUPER_AGENT_API_URL: 'http://127.0.0.1:4444',
    SUPER_AGENT_COMMANDER_ID: 'cmd-legacy',
    SUPER_AGENT_MCP_ROLE: 'global',
  });
  assert.equal(legacyGlobal.role, 'global');
  assert.equal(legacyGlobal.commanderSessionId, 'cmd-legacy');
  assert.equal(resolveMcpBridgeConfig({ SUPER_AGENT_MCP_ROLE: 'global_chat' }).role, 'global');
});

test('commander role keeps orchestration tools and can modify any Goal of its project', () => {
  const names = new Set(getToolsForMcpRole('commander').map((tool) => tool.name));

  for (const required of [
    'list_nodes_and_capabilities',
    'dispatch_operator',
    'send_to_operator',
    'inspect_operator',
    'merge_operator_branch',
    'stop_operator',
    'routing_policy',
    'goal_get_active',
    'goal_draft',
    'goal_control',
    'goal_list',
    'goal_get_report',
    // Takeover / optimise flow: the Commander may write the Goal ledger directly.
    'goal_update_plan',
    'goal_upsert_todo',
    'goal_record_criterion_result',
    'goal_verify_criterion',
    'goal_write_report',
  ]) {
    assert.ok(names.has(required), `commander must expose ${required}`);
  }

  for (const forbidden of [
    'goal_get_state',
    'goal_request_human_decision',
    'goal_complete',
  ]) {
    assert.ok(!names.has(forbidden), `commander must not expose ${forbidden}`);
  }
});

test('goal_control schema exposes start, merge, extend_duration and takeover actions for the commander', () => {
  const tool = getToolsForMcpRole('commander').find((item) => item.name === 'goal_control');
  assert.ok(tool, "commander must expose goal_control");

  const schema = tool!.inputSchema as {
    properties?: {
      action?: { enum?: string[] };
      extraMinutes?: { type?: string };
      maxDurationMinutes?: { type?: string; minimum?: number };
      wakeup?: { type?: string };
    };
  };
  const actions = schema.properties?.action?.enum ?? [];
  for (const expected of [
    'start',
    'merge',
    'pause',
    'resume',
    'abort',
    'approve_gate',
    'append_note',
    'extend_duration',
    'takeover',
  ]) {
    assert.ok(actions.includes(expected), `goal_control action enum must include ${expected}`);
  }

  assert.equal(schema.properties?.extraMinutes?.type, 'number');
  assert.equal(schema.properties?.maxDurationMinutes?.type, 'number');
  assert.equal(schema.properties?.maxDurationMinutes?.minimum, 720);
  assert.equal(schema.properties?.wakeup?.type, 'boolean');
});

test('dispatch_operator and goal_draft schemas expose workspace targeting fields', () => {
  const commanderTools = getToolsForMcpRole('commander');
  const dispatch = commanderTools.find((item) => item.name === 'dispatch_operator');
  assert.ok(dispatch, 'commander must expose dispatch_operator');
  const dispatchSchema = dispatch!.inputSchema as {
    properties?: Record<string, { type?: string; enum?: string[] }>;
  };
  assert.equal(dispatchSchema.properties?.repoId?.type, 'string');
  assert.equal(dispatchSchema.properties?.writeAccess?.type, 'string');
  assert.deepEqual(dispatchSchema.properties?.writeAccess?.enum, ['readonly', 'write']);

  const runnerDispatch = getToolsForMcpRole('goal_runner').find((item) => item.name === 'dispatch_operator');
  assert.ok(runnerDispatch, 'goal_runner must reuse dispatch_operator');
  const runnerDispatchSchema = runnerDispatch!.inputSchema as {
    properties?: Record<string, unknown>;
  };
  assert.ok('repoId' in (runnerDispatchSchema.properties ?? {}));
  assert.ok('writeAccess' in (runnerDispatchSchema.properties ?? {}));

  const draft = commanderTools.find((item) => item.name === 'goal_draft');
  assert.ok(draft, 'commander must expose goal_draft');
  const draftSchema = draft!.inputSchema as {
    properties?: Record<string, { type?: string }>;
  };
  assert.equal(draftSchema.properties?.baseRepoId?.type, 'string');
});

test('global role retains its existing tool set without Goal tools', () => {
  const names = getToolsForMcpRole('global').map((tool) => tool.name);
  assert.deepEqual(names, [
    'list_projects_metadata',
    'inspect_project_commander',
    'dispatch_to_project_commander',
    'list_nodes_and_capabilities',
    'dispatch_operator',
    'send_to_operator',
    'inspect_operator',
    'stop_operator',
    'routing_policy',
  ]);
});

test('goal_runner exposes only Operator tools plus the eight ledger tools', () => {
  const tools = getToolsForMcpRole('goal_runner');
  const names = tools.map((tool) => tool.name);

  assert.deepEqual(names, [
    'list_nodes_and_capabilities',
    'dispatch_operator',
    'send_to_operator',
    'inspect_operator',
    'merge_operator_branch',
    'stop_operator',
    'goal_get_state',
    'goal_update_plan',
    'goal_upsert_todo',
    'goal_record_criterion_result',
    'goal_write_report',
    'goal_verify_criterion',
    'goal_request_human_decision',
    'goal_complete',
  ]);

  for (const forbidden of [
    'routing_policy',
    'goal_draft',
    'goal_control',
    'goal_list',
    'goal_delete_criterion',
    'goal_update_criterion',
    'goal_replace_criteria',
    'goal_remove_criterion',
    'goal_merge_default_branch',
    'goal_merge',
  ]) {
    assert.ok(!names.includes(forbidden), `goal_runner must not expose ${forbidden}`);
  }

  assert.deepEqual(
    names.filter((name) => /criteri/i.test(name)),
    ['goal_record_criterion_result', 'goal_verify_criterion'],
    'criterion recording and command verification are the only criteria-related tools',
  );

  const verifyTool = tools.find((tool) => tool.name === 'goal_verify_criterion');
  assert.ok(verifyTool, 'goal_runner must expose goal_verify_criterion');
  const verifySchema = verifyTool!.inputSchema as {
    required?: string[];
    properties?: Record<string, { type?: string }>;
  };
  assert.deepEqual(verifySchema.required, ['criterionId']);
  assert.deepEqual(Object.keys(verifySchema.properties ?? {}).sort(), ['criterionId', 'goalId']);
  assert.equal(verifySchema.properties?.criterionId?.type, 'string');
  assert.equal(verifySchema.properties?.goalId?.type, 'string');

  const recordTool = tools.find((tool) => tool.name === 'goal_record_criterion_result');
  assert.ok(recordTool);
  const properties = recordTool.inputSchema.properties as Record<string, unknown>;
  assert.deepEqual(Object.keys(properties).sort(), [
    'criterionId',
    'evidenceArtifacts',
    'evidenceContent',
    'evidenceFileName',
    'goalId',
    'outputExcerpt',
    'status',
    'summary',
  ]);
  assert.equal(
    (properties.summary as { type?: string }).type,
    'string',
    'goal_record_criterion_result must accept an optional free-form verification summary',
  );

  const reportTool = tools.find((tool) => tool.name === 'goal_write_report');
  assert.ok(reportTool, 'goal_runner must expose goal_write_report');
  const reportSchema = reportTool!.inputSchema as {
    required?: string[];
    properties?: Record<string, { type?: string }>;
  };
  assert.deepEqual(reportSchema.required, ['content']);
  assert.deepEqual(Object.keys(reportSchema.properties ?? {}), ['goalId', 'content']);
  assert.equal(reportSchema.properties?.content?.type, 'string');
  assert.equal(reportSchema.properties?.goalId?.type, 'string');
});

test('goal_draft criterion schema keeps kind optional and defaults to agent', () => {
  const draftTool = getToolsForMcpRole('commander').find((tool) => tool.name === 'goal_draft');
  assert.ok(draftTool, 'commander must expose goal_draft');
  const draftSchema = draftTool!.inputSchema as {
    properties?: {
      criteria?: {
        items?: {
          required?: string[];
          properties?: Record<string, { type?: string; enum?: string[]; description?: string }>;
        };
      };
    };
  };
  const items = draftSchema.properties?.criteria?.items;
  assert.ok(items, 'goal_draft must expose criteria items schema');
  assert.deepEqual(items!.required, ['title'], 'criteria kind must be optional (defaults to agent)');
  assert.deepEqual(items!.properties?.kind?.enum, ['agent', 'command', 'artifact', 'manual']);
  assert.equal(items!.properties?.kind?.type, 'string');
  assert.equal(items!.properties?.command?.type, 'string');
  assert.ok(
    !(items!.required ?? []).includes('command'),
    'criteria command must stay optional',
  );
});

test('Goal tools send expected HTTP methods, paths, queries, and payloads', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const baseConfig: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  const cases: Array<{
    role: McpBridgeRole;
    tool: string;
    args: Record<string, unknown>;
    method: 'GET' | 'POST';
    pathname: string;
    body?: Record<string, unknown>;
  }> = [
    {
      role: 'commander',
      tool: 'goal_get_active',
      args: {},
      method: 'GET',
      pathname: '/api/internal/mcp/goal/state',
    },
    {
      role: 'commander',
      tool: 'goal_draft',
      args: { prompt: 'Add Goal MCP bridge', baseBranch: 'dev' },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/draft',
      body: {
        projectId: 'proj-1',
        prompt: 'Add Goal MCP bridge',
        baseBranch: 'dev',
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'commander',
      tool: 'goal_control',
      args: { goalId: 'goal-1', action: 'pause', note: 'waiting for review', phaseId: 'phase-1' },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/control',
      body: {
        projectId: 'proj-1',
        goalId: 'goal-1',
        action: 'pause',
        note: 'waiting for review',
        phaseId: 'phase-1',
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'goal_runner',
      tool: 'goal_get_state',
      args: {},
      method: 'GET',
      pathname: '/api/internal/mcp/goal/state',
    },
    {
      role: 'goal_runner',
      tool: 'goal_update_plan',
      args: {
        planMd: '# Plan',
        phases: [
          { id: 'phase-1', title: 'Implement', objective: 'Ship bridge', status: 'running', gateType: 'auto' },
        ],
      },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/update-plan',
      body: {
        projectId: 'proj-1',
        planMd: '# Plan',
        phases: [
          { id: 'phase-1', title: 'Implement', objective: 'Ship bridge', status: 'running', gateType: 'auto' },
        ],
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'goal_runner',
      tool: 'goal_upsert_todo',
      args: {
        id: 'todo-1',
        phaseId: 'phase-1',
        title: 'Implement bridge',
        detail: 'Only touch mcp-bridge.ts and tests',
        status: 'in_progress',
        operatorSessionId: 'op-1',
        resultSummary: 'In progress',
      },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/upsert-todo',
      body: {
        projectId: 'proj-1',
        id: 'todo-1',
        phaseId: 'phase-1',
        title: 'Implement bridge',
        detail: 'Only touch mcp-bridge.ts and tests',
        status: 'in_progress',
        operatorSessionId: 'op-1',
        resultSummary: 'In progress',
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'goal_runner',
      tool: 'goal_record_criterion_result',
      args: {
        criterionId: 'crit-build',
        status: 'passed',
        summary: 'Ran pnpm build; all packages compiled cleanly.',
        outputExcerpt: 'build passed',
        evidenceContent: '# evidence',
        evidenceFileName: 'build.md',
      },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/record-criterion',
      body: {
        projectId: 'proj-1',
        criterionId: 'crit-build',
        status: 'passed',
        summary: 'Ran pnpm build; all packages compiled cleanly.',
        outputExcerpt: 'build passed',
        evidenceContent: '# evidence',
        evidenceFileName: 'build.md',
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'goal_runner',
      tool: 'goal_write_report',
      args: { content: '# Goal Report\n\n- done' },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/write-report',
      body: {
        projectId: 'proj-1',
        content: '# Goal Report\n\n- done',
        commanderSessionId: 'cmd-session-1',
      },
    },
    {
      role: 'goal_runner',
      tool: 'goal_request_human_decision',
      args: {
        reason: 'manual_gate',
        summary: 'Need approval before final integration',
        options: ['Merge via Commander', 'Keep integration branch'],
      },
      method: 'POST',
      pathname: '/api/internal/mcp/goal/request-human',
      body: {
        projectId: 'proj-1',
        reason: 'manual_gate',
        summary: 'Need approval before final integration',
        options: ['Merge via Commander', 'Keep integration branch'],
        commanderSessionId: 'cmd-session-1',
      },
    },
  ];

  for (const item of cases) {
    const config: McpBridgeConfig = { ...baseConfig, role: item.role };
    const result = await executeMcpToolCall(config, item.tool, item.args);
    assert.equal(result.isError, undefined, `${item.tool} unexpectedly failed: ${JSON.stringify(result)}`);

    const request = mock.requests.at(-1);
    assert.ok(request, `${item.tool} must send an HTTP request`);
    assert.equal(request.method, item.method);
    assert.equal(request.pathname, item.pathname);

    if (item.method === 'GET') {
      assert.equal(request.body, undefined);
      assert.equal(request.searchParams.get('commanderSessionId'), 'cmd-session-1');
      assert.deepEqual([...request.searchParams.keys()], ['commanderSessionId']);
    } else {
      assert.deepEqual(request.body, item.body);
    }

    const payload = JSON.parse(result.content[0].text) as { ok: boolean };
    assert.equal(payload.ok, true);
  }
});

test('dispatch_operator and goal_draft pass through workspace targeting fields only when provided', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const commanderConfig: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  let result = await executeMcpToolCall(commanderConfig, 'dispatch_operator', {
    title: 'Fix service',
    prompt: 'Fix svc-a',
    repoId: 'services/svc-a',
    writeAccess: 'write',
  });
  assert.equal(result.isError, undefined);
  let request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.pathname, '/api/internal/mcp/dispatch-operator');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    title: 'Fix service',
    prompt: 'Fix svc-a',
    repoId: 'services/svc-a',
    writeAccess: 'write',
    commanderSessionId: 'cmd-session-1',
  });

  result = await executeMcpToolCall(commanderConfig, 'dispatch_operator', {
    title: 'Read-only audit',
    prompt: 'Audit workspace',
  });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    title: 'Read-only audit',
    prompt: 'Audit workspace',
    commanderSessionId: 'cmd-session-1',
  });
  assert.ok(!Object.prototype.hasOwnProperty.call(request.body, 'repoId'));
  assert.ok(!Object.prototype.hasOwnProperty.call(request.body, 'writeAccess'));

  const runnerConfig: McpBridgeConfig = { ...commanderConfig, role: 'goal_runner' };
  result = await executeMcpToolCall(runnerConfig, 'dispatch_operator', {
    title: 'Goal task',
    prompt: 'Inspect svc-b',
    repoId: 'services/svc-b',
    writeAccess: 'readonly',
  });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.body?.repoId, 'services/svc-b');
  assert.equal(request.body?.writeAccess, 'readonly');

  result = await executeMcpToolCall(commanderConfig, 'goal_draft', {
    prompt: 'Plan multi-repo rollout',
    baseRepoId: 'services/svc-a',
  });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.pathname, '/api/internal/mcp/goal/draft');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    prompt: 'Plan multi-repo rollout',
    baseRepoId: 'services/svc-a',
    commanderSessionId: 'cmd-session-1',
  });

  result = await executeMcpToolCall(commanderConfig, 'goal_draft', {
    prompt: 'Plan single-repo rollout',
  });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    prompt: 'Plan single-repo rollout',
    commanderSessionId: 'cmd-session-1',
  });
  assert.ok(!Object.prototype.hasOwnProperty.call(request.body, 'baseRepoId'));
});

test('goal_complete returns readable 409 failure details including failedCriteria', async (context) => {
  const mock = await startMockControlPlane((request, response) => {
    if (request.pathname === '/api/internal/mcp/goal/complete') {
      response.writeHead(409, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: 'Required acceptance criteria are not all passed',
          failedCriteria: [
            {
              id: 'crit-build',
              title: 'Build passes',
              required: true,
              status: 'failed',
              command: 'pnpm build',
            },
            {
              id: 'crit-tests',
              title: 'Unit tests pass',
              required: true,
              status: 'pending',
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  });
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'goal_runner',
  };

  const result = await executeMcpToolCall(config, 'goal_complete', { summary: 'All work finished' });
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  const message = result.content[0].text;

  assert.match(message, /Control Plane error \(409\)/);
  assert.match(message, /error: Required acceptance criteria are not all passed/);
  assert.match(message, /failedCriteria \(2\):/);
  assert.match(message, /id=crit-build \| title=Build passes \| required=true \| status=failed/);
  assert.match(message, /id=crit-tests \| title=Unit tests pass \| required=true \| status=pending/);

  const request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.pathname, '/api/internal/mcp/goal/complete');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    summary: 'All work finished',
    commanderSessionId: 'cmd-session-1',
  });
});

test('goal_runner cannot bypass the tool allowlist through direct tool calls', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'goal_runner',
  };

  for (const toolName of ['goal_control', 'routing_policy', 'goal_draft']) {
    const result = await executeMcpToolCall(config, toolName, { action: 'set', content: 'x' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not available for MCP role goal_runner/);
  }
  assert.equal(mock.requests.length, 0);
});

test('goal_list and goal_get_report schemas and annotations stay read-only for the commander', () => {
  const commanderTools = getToolsForMcpRole('commander');
  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  const listTool = commanderTools.find((tool) => tool.name === 'goal_list');
  assert.ok(listTool, 'commander must expose goal_list');
  assert.deepEqual(listTool!.annotations, readOnlyAnnotations);
  const listSchema = listTool!.inputSchema as {
    properties?: Record<string, { type?: string }>;
  };
  assert.deepEqual(Object.keys(listSchema.properties ?? {}).sort(), ['includeActive', 'limit']);
  assert.equal(listSchema.properties?.limit?.type, 'number');
  assert.equal(listSchema.properties?.includeActive?.type, 'boolean');

  const reportTool = commanderTools.find((tool) => tool.name === 'goal_get_report');
  assert.ok(reportTool, 'commander must expose goal_get_report');
  assert.deepEqual(reportTool!.annotations, readOnlyAnnotations);
  const reportSchema = reportTool!.inputSchema as {
    properties?: Record<string, { type?: string }>;
  };
  assert.deepEqual(Object.keys(reportSchema.properties ?? {}), ['goalId']);
  assert.equal(reportSchema.properties?.goalId?.type, 'string');
});

test('buildMcpToolRequest maps goal_list, goal_get_report, and goal_verify_criterion to the locked contract', () => {
  const commanderConfig: McpBridgeConfig = {
    apiUrl: 'http://127.0.0.1:4310',
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  assert.deepEqual(
    buildMcpToolRequest('commander', 'goal_list', { limit: 20, includeActive: false }, commanderConfig),
    {
      method: 'GET',
      path: '/api/internal/mcp/goal/list',
      query: { commanderSessionId: 'cmd-session-1', limit: '20', includeActive: 'false' },
    },
  );

  assert.deepEqual(buildMcpToolRequest('commander', 'goal_list', {}, commanderConfig), {
    method: 'GET',
    path: '/api/internal/mcp/goal/list',
    query: { commanderSessionId: 'cmd-session-1', limit: undefined, includeActive: undefined },
  });

  assert.deepEqual(
    buildMcpToolRequest('commander', 'goal_get_report', { goalId: 'goal-7' }, commanderConfig),
    {
      method: 'GET',
      path: '/api/internal/mcp/goal/report',
      query: { commanderSessionId: 'cmd-session-1', goalId: 'goal-7' },
    },
  );

  assert.deepEqual(buildMcpToolRequest('commander', 'goal_get_report', {}, commanderConfig), {
    method: 'GET',
    path: '/api/internal/mcp/goal/report',
    query: { commanderSessionId: 'cmd-session-1', goalId: undefined },
  });

  const runnerConfig: McpBridgeConfig = { ...commanderConfig, role: 'goal_runner' };
  assert.deepEqual(
    buildMcpToolRequest(
      'goal_runner',
      'goal_verify_criterion',
      { criterionId: 'crit-build', goalId: 'goal-7' },
      runnerConfig,
    ),
    {
      method: 'POST',
      path: '/api/internal/mcp/goal/verify-criterion',
      body: {
        projectId: 'proj-1',
        criterionId: 'crit-build',
        goalId: 'goal-7',
        commanderSessionId: 'cmd-session-1',
      },
    },
  );

  // The Commander may verify a criterion too; without goalId the key stays out
  // of the body so the server falls back to the project's active Goal.
  assert.deepEqual(
    buildMcpToolRequest('commander', 'goal_verify_criterion', { criterionId: 'crit-build' }, commanderConfig),
    {
      method: 'POST',
      path: '/api/internal/mcp/goal/verify-criterion',
      body: {
        projectId: 'proj-1',
        criterionId: 'crit-build',
        commanderSessionId: 'cmd-session-1',
      },
    },
  );

  assert.throws(
    () => buildMcpToolRequest('commander', 'goal_complete', { summary: 'done' }, commanderConfig),
    /not available for MCP role commander/,
  );
});

test('goal_list and goal_get_report omit undefined query params over HTTP', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  let result = await executeMcpToolCall(config, 'goal_list', { limit: 5 });
  assert.equal(result.isError, undefined);
  let request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.method, 'GET');
  assert.equal(request.pathname, '/api/internal/mcp/goal/list');
  assert.equal(request.searchParams.get('limit'), '5');
  assert.equal(request.searchParams.get('includeActive'), null);

  result = await executeMcpToolCall(config, 'goal_get_report', {});
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.method, 'GET');
  assert.equal(request.pathname, '/api/internal/mcp/goal/report');
  assert.equal(request.searchParams.get('goalId'), null);
  assert.equal(request.searchParams.get('commanderSessionId'), 'cmd-session-1');

  const runnerConfig: McpBridgeConfig = { ...config, role: 'goal_runner' };
  result = await executeMcpToolCall(runnerConfig, 'goal_verify_criterion', { criterionId: 'crit-build' });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.pathname, '/api/internal/mcp/goal/verify-criterion');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    criterionId: 'crit-build',
    commanderSessionId: 'cmd-session-1',
  });
});

/* ============================================================
   WAVE 3 — COMMANDER TAKEOVER / EXTEND SEAM
   ============================================================ */

test('dispatch_operator forwards an explicit goalId and omits it otherwise', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  const dispatch = getToolsForMcpRole('commander').find((tool) => tool.name === 'dispatch_operator');
  assert.ok(dispatch, 'commander must expose dispatch_operator');
  const properties = (dispatch!.inputSchema as { properties?: Record<string, { type?: string }> })
    .properties;
  assert.equal(properties?.goalId?.type, 'string');

  let result = await executeMcpToolCall(config, 'dispatch_operator', {
    title: 'Continue on the Goal branch',
    prompt: 'Implement the next slice',
    goalId: '  goal-7  ',
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  let request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.pathname, '/api/internal/mcp/dispatch-operator');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    title: 'Continue on the Goal branch',
    prompt: 'Implement the next slice',
    goalId: 'goal-7',
    commanderSessionId: 'cmd-session-1',
  });

  // Omitted / blank goalId must not leak an empty field to the control plane.
  result = await executeMcpToolCall(config, 'dispatch_operator', {
    title: 'Plain task',
    prompt: 'No Goal binding',
    goalId: '   ',
  });
  assert.equal(result.isError, undefined);
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    title: 'Plain task',
    prompt: 'No Goal binding',
    commanderSessionId: 'cmd-session-1',
  });
});

test('commander goal_control sends extend_duration / takeover with their options', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  let result = await executeMcpToolCall(config, 'goal_control', {
    goalId: 'goal-7',
    action: 'extend_duration',
    extraMinutes: 120,
    wakeup: false,
    note: '还需要时间',
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  let request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(request.pathname, '/api/internal/mcp/goal/control');
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    goalId: 'goal-7',
    action: 'extend_duration',
    extraMinutes: 120,
    wakeup: false,
    note: '还需要时间',
    commanderSessionId: 'cmd-session-1',
  });

  result = await executeMcpToolCall(config, 'goal_control', {
    goalId: 'goal-7',
    action: 'takeover',
    maxDurationMinutes: 1440,
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  request = mock.requests.at(-1);
  assert.ok(request);
  assert.deepEqual(request.body, {
    projectId: 'proj-1',
    goalId: 'goal-7',
    action: 'takeover',
    maxDurationMinutes: 1440,
    commanderSessionId: 'cmd-session-1',
  });
});

test('commander can write the Goal ledger with an explicit goalId', async (context) => {
  const mock = await startMockControlPlane();
  context.after(() => mock.close());

  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander',
  };

  const cases: Array<{ tool: string; args: Record<string, unknown>; pathname: string }> = [
    {
      tool: 'goal_update_plan',
      args: { goalId: 'goal-7', planMd: '# Plan' },
      pathname: '/api/internal/mcp/goal/update-plan',
    },
    {
      tool: 'goal_upsert_todo',
      args: { goalId: 'goal-7', title: 'Optimise slice' },
      pathname: '/api/internal/mcp/goal/upsert-todo',
    },
    {
      tool: 'goal_record_criterion_result',
      args: { goalId: 'goal-7', criterionId: 'crit-build', status: 'passed' },
      pathname: '/api/internal/mcp/goal/record-criterion',
    },
    {
      tool: 'goal_verify_criterion',
      args: { goalId: 'goal-7', criterionId: 'crit-build' },
      pathname: '/api/internal/mcp/goal/verify-criterion',
    },
    {
      tool: 'goal_write_report',
      args: { goalId: 'goal-7', content: '# Report' },
      pathname: '/api/internal/mcp/goal/write-report',
    },
  ];

  for (const item of cases) {
    const result = await executeMcpToolCall(config, item.tool, item.args);
    assert.equal(result.isError, undefined, `${item.tool} failed: ${JSON.stringify(result)}`);
    const request = mock.requests.at(-1);
    assert.ok(request, `${item.tool} must send an HTTP request`);
    assert.equal(request.method, 'POST');
    assert.equal(request.pathname, item.pathname);
    assert.equal(request.body?.goalId, 'goal-7', `${item.tool} must forward goalId`);
    assert.equal(request.body?.commanderSessionId, 'cmd-session-1');
  }

  // Omitting goalId keeps the key out of the body so the server falls back to
  // the project's active Goal.
  const fallback = await executeMcpToolCall(config, 'goal_update_plan', { planMd: '# Plan' });
  assert.equal(fallback.isError, undefined);
  const request = mock.requests.at(-1);
  assert.ok(request);
  assert.equal(Object.prototype.hasOwnProperty.call(request.body ?? {}, 'goalId'), false);

  // Runner-only tools stay out of the Commander allowlist.
  for (const toolName of ['goal_request_human_decision', 'goal_complete', 'goal_get_state']) {
    const denied = await executeMcpToolCall(config, toolName, { summary: 'x', reason: 'x' });
    assert.equal(denied.isError, true, `${toolName} must stay unavailable to the commander`);
    assert.match(denied.content[0].text, /not available for MCP role commander/);
  }
});

async function allocateClosedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

test('mcp-bridge auto-switches to SUPER_AGENT_RUNTIME_FILE apiBaseUrl on ECONNREFUSED and retries once', async () => {
  const deadPort = await allocateClosedPort();
  const mock = await startMockControlPlane();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mcp-reconnect-'));
  const runtimeFile = path.join(tmpDir, 'runtime-server.json');

  try {
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ apiBaseUrl: mock.apiUrl, pid: process.pid, updatedAt: new Date().toISOString() }),
      'utf8',
    );

    const config: McpBridgeConfig = resolveMcpBridgeConfig({
      SUPER_AGENT_API_URL: `http://127.0.0.1:${deadPort}`,
      SUPER_AGENT_RUNTIME_FILE: runtimeFile,
      SUPER_AGENT_PROJECT_ID: 'proj-1',
      SUPER_AGENT_COMMANDER_ID: 'cmd-1',
      SUPER_AGENT_MCP_ROLE: 'commander',
    });
    assert.equal(config.runtimeFile, runtimeFile);

    const result = await executeMcpToolCall(config, 'list_nodes_and_capabilities', {});
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(mock.requests.length, 1);
    assert.equal(config.apiUrl, mock.apiUrl);

    // Subsequent call uses the updated in-memory apiUrl directly
    const second = await executeMcpToolCall(config, 'list_nodes_and_capabilities', {});
    assert.equal(second.isError, undefined, JSON.stringify(second));
    assert.equal(mock.requests.length, 2);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-bridge surfaces underlying cause and target URL instead of bare fetch failed', async () => {
  const deadPort = await allocateClosedPort();
  const config: McpBridgeConfig = {
    apiUrl: `http://127.0.0.1:${deadPort}`,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-1',
    role: 'commander',
  };

  const result = await executeMcpToolCall(config, 'goal_update_plan', { planMd: '# Plan' });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /ECONNREFUSED/);
  assert.match(text, new RegExp(`\\[POST http://127\\.0\\.0\\.1:${deadPort}/api/internal/mcp/`));

  const formatted = formatMcpFetchError(
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4310'), {
        code: 'ECONNREFUSED',
        address: '127.0.0.1',
        port: 4310,
      }),
    }),
    'POST',
    'http://127.0.0.1:4310/api/internal/mcp/test',
  );
  assert.equal(
    formatted,
    'fetch failed (ECONNREFUSED 127.0.0.1:4310) [POST http://127.0.0.1:4310/api/internal/mcp/test]',
  );
});
