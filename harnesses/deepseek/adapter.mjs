// Super Agent Harness Adapter for DeepSeek (DeepSeek / OpenAI-compatible API SDK).
//
// Zero-dependency Node >= 22 ESM port of adapter.py — same stdin/stdout NDJSON
// protocol, byte-for-byte behavior parity:
//
//   - mode = "sdk": built-in isolated DeepSeek / OpenAI-compatible streaming
//     agentic runner with native workspace tools, per-session history
//     persistence, custom headers, and Super Agent MCP tool bridging (works
//     out of the box with a DeepSeek API key).
//
// The legacy local `dsh` CLI mode has been retired: any `run_turn`/`probe`
// message that still carries `mode = "cli"` falls back to the SDK path below.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';

const DEFAULT_DEEPSEEK_MODELS = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', source: 'detected' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', source: 'detected' },
];

// Cloudflare (Error 1010) blocks interpreter-default User-Agents, so every
// outbound request must send a clean, browser/SDK-like UA unless the caller
// explicitly overrides it via custom headers.
const DEFAULT_USER_AGENT = 'OpenAI/JS 4.86.0';

/* ============================================================
   STDOUT NDJSON PROTOCOL
   ============================================================ */

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/* ============================================================
   TURN REGISTRY (cancel / preemption)
   ============================================================ */

const activeTasks = new Map(); // sessionId -> { token, ctrl }
let turnSeq = 0;

function isCurrentTurn(sessionId, token) {
  const cur = activeTasks.get(sessionId);
  return cur !== undefined && cur.token === token;
}

function terminateExistingTask(sessionId) {
  const prev = activeTasks.get(sessionId);
  activeTasks.delete(sessionId);
  if (prev) {
    try {
      prev.ctrl.abort();
    } catch {
      // ignore
    }
  }
}

/* ============================================================
   HEADER HELPERS
   ============================================================ */

/** Merge header dicts case-insensitively so overrides replace (not duplicate)
 * base keys such as `Content-Type` vs `content-type`. */
function mergeHeaders(base, overrides) {
  const merged = {};
  const seen = {};
  for (const [key, value] of Object.entries(base)) {
    merged[key] = value;
    seen[key.toLowerCase()] = key;
  }
  for (const [key, value] of Object.entries(overrides)) {
    const lowered = key.toLowerCase();
    const existing = seen[lowered];
    if (existing !== undefined) {
      delete merged[existing];
    }
    merged[key] = value;
    seen[lowered] = key;
  }
  return merged;
}

function parseCustomHeaders(raw, sessionId) {
  const out = {};
  if (!raw) return out;
  const expanded = String(raw).replace(/\{\{\s*session_id\s*\}\}/g, sessionId);
  for (const line of expanded.split(/\r?\n/)) {
    const m = line.trim().match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (m && m[1]) out[m[1]] = m[2];
  }
  return out;
}

/* ============================================================
   WORKSPACE TOOLS
   ============================================================ */

function workspaceTools(perm) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file in the workspace.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', description: 'Relative or absolute path.' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'List files and directories under a path.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Directory path (default .).' } },
        },
      },
    },
  ];
  if (perm !== 'read-only') {
    tools.push(
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write or overwrite a file in the workspace.',
          parameters: {
            type: 'object',
            required: ['path', 'content'],
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'run_command',
          description: 'Run a shell command inside the workspace.',
          parameters: {
            type: 'object',
            required: ['command'],
            properties: { command: { type: 'string' } },
          },
        },
      },
    );
  }
  return tools;
}

function runShellCommand(command, cwd) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true });
    } catch (exc) {
      resolve([String(exc), true]);
      return;
    }
    const decOut = new StringDecoder('utf8');
    const decErr = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout.on('data', (chunk) => {
      stdout += decOut.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += decErr.write(chunk);
    });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += decOut.end();
      stderr += decErr.end();
      if (timedOut) {
        const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
        const out = `${combined ? `${combined}\n` : ''}Command timed out after 60 seconds`.slice(0, 4000);
        resolve([out, true]);
        return;
      }
      const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
      const out = combined.slice(0, 4000) || `Exit code ${code}`;
      resolve([out, code !== 0]);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 60_000);
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

async function execWorkspaceTool(name, args, cwd) {
  try {
    if (name === 'read_file') {
      const p = path.resolve(cwd, String(args.path ?? ''));
      const data = fs.readFileSync(p, 'utf8');
      return [data.slice(0, 16_000), false];
    }
    if (name === 'list_dir') {
      const p = path.resolve(cwd, String(args.path ?? '.'));
      const entries = fs.readdirSync(p).sort().slice(0, 200);
      return [entries.join('\n'), false];
    }
    if (name === 'write_file') {
      const p = path.resolve(cwd, String(args.path ?? ''));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(args.content ?? ''), 'utf8');
      return [`Wrote ${p}`, false];
    }
    if (name === 'run_command') {
      return await runShellCommand(String(args.command ?? ''), cwd);
    }
    return [`Unknown tool: ${name}`, true];
  } catch (exc) {
    return [String(exc && exc.message !== undefined ? exc.message : exc), true];
  }
}

/* ============================================================
   SUPER AGENT MCP TOOL BRIDGE
   ============================================================ */

function superAgentMcpTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'list_nodes_and_capabilities',
        description: 'List online Nodes (hardware metrics, slots, notes) and enabled Harnesses/Models.',
        parameters: { type: 'object', properties: { includeOffline: { type: 'boolean' } } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'dispatch_operator',
        description: 'Spawn a new Operator on a selected Node with Harness, Model, and task prompt.',
        parameters: {
          type: 'object',
          required: ['title', 'nodeId', 'harnessId', 'modelId', 'prompt'],
          properties: {
            title: { type: 'string' },
            nodeId: { type: 'string' },
            harnessId: { type: 'string' },
            modelId: { type: 'string' },
            prompt: { type: 'string' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'send_to_operator',
        description: 'Send follow-up instructions to an existing Operator.',
        parameters: {
          type: 'object',
          required: ['operatorId', 'prompt'],
          properties: { operatorId: { type: 'string' }, prompt: { type: 'string' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'inspect_operator',
        description: 'Inspect Operator status, summary, changed files, and git diff.',
        parameters: {
          type: 'object',
          required: ['operatorId'],
          properties: { operatorId: { type: 'string' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'merge_operator_branch',
        description: 'Merge a completed Operator branch into the project default branch.',
        parameters: {
          type: 'object',
          required: ['operatorId'],
          properties: { operatorId: { type: 'string' }, commitMessage: { type: 'string' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'stop_operator',
        description: 'Stop a currently running Operator.',
        parameters: {
          type: 'object',
          required: ['operatorId'],
          properties: { operatorId: { type: 'string' } },
        },
      },
    },
  ];
}

const MCP_ROUTE_MAP = {
  list_nodes_and_capabilities: '/capabilities',
  dispatch_operator: '/dispatch-operator',
  send_to_operator: '/send-to-operator',
  inspect_operator: '/inspect-operator',
  merge_operator_branch: '/merge-operator',
  stop_operator: '/stop-operator',
};

async function callSuperAgentControlPlane(toolName, args, mcpEnv) {
  const route = MCP_ROUTE_MAP[toolName];
  if (!route) return [`Unknown MCP tool: ${toolName}`, true];
  const apiUrl = (mcpEnv.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const payload = {
    projectId: mcpEnv.SUPER_AGENT_PROJECT_ID || '',
    commanderSessionId: mcpEnv.SUPER_AGENT_COMMANDER_ID || '',
    ...args,
  };
  try {
    const resp = await fetch(`${apiUrl}/api/internal/mcp${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    return [await resp.text(), false];
  } catch (exc) {
    return [String(exc && exc.message !== undefined ? exc.message : exc), true];
  }
}

/* ============================================================
   BROWSER MCP BRIDGE (control-plane hosted Chrome)
   ============================================================ */

async function fetchBrowserTools(browserEnv) {
  const apiUrl = (browserEnv.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const projectId = browserEnv.SUPER_AGENT_PROJECT_ID || '';
  const resp = await fetch(
    `${apiUrl}/api/internal/browser/tools?projectId=${encodeURIComponent(projectId)}`,
    {
      headers: { Accept: 'application/json', 'User-Agent': DEFAULT_USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (Array.isArray(data)) return data;
  return data && Array.isArray(data.tools) ? data.tools : [];
}

async function callBrowserTool(toolName, args, browserEnv) {
  const apiUrl = (browserEnv.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const projectId = browserEnv.SUPER_AGENT_PROJECT_ID || '';
  try {
    const resp = await fetch(`${apiUrl}/api/internal/browser/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': DEFAULT_USER_AGENT,
      },
      body: JSON.stringify({ projectId, name: toolName, arguments: args }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await resp.text();
    if (!resp.ok) return [text || `HTTP ${resp.status}`, true];
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [text, false];
    }
    if (parsed && Array.isArray(parsed.content)) {
      const out = parsed.content
        .map((part) => (part && part.type === 'text' ? part.text : JSON.stringify(part)))
        .join('\n');
      return [out, Boolean(parsed.isError)];
    }
    return [text, false];
  } catch (exc) {
    return [String(exc && exc.message !== undefined ? exc.message : exc), true];
  }
}

/* ============================================================
   SDK TURN RUNNER
   ============================================================ */

async function runTurnSdk(cmd) {
  const sessionId = cmd.sessionId;
  const provider = cmd.provider && typeof cmd.provider === 'object' ? cmd.provider : {};
  const apiKey = String(provider.apiKey ?? '').trim();

  if (!apiKey) {
    emit({
      type: 'error',
      sessionId,
      code: 'CONFIG_REQUIRED',
      message: '尚未配置 DeepSeek API Key。请在设置中填写 API Key。',
    });
    return;
  }

  terminateExistingTask(sessionId);
  const ctrl = new AbortController();
  turnSeq += 1;
  const turnToken = turnSeq;
  activeTasks.set(sessionId, { token: turnToken, ctrl });

  const baseUrl = (String(provider.baseUrl ?? '').trim() || 'https://api.deepseek.com').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
  let model = String(cmd.model ?? 'deepseek-chat').trim();
  if (model.endsWith('[1m]')) {
    model = model.slice(0, -4);
  }
  const cwd = String(cmd.cwd ?? '') || process.cwd();
  const perm = String(cmd.permissionLevel ?? 'workspace-auto');
  const systemAppend = String(cmd.systemAppend ?? '').trim();
  const mcpServers =
    cmd.mcpServers && typeof cmd.mcpServers === 'object' && !Array.isArray(cmd.mcpServers) ? cmd.mcpServers : {};
  const hasSuperAgentMcp = Object.prototype.hasOwnProperty.call(mcpServers, 'super_agent');
  const mcpEnv = hasSuperAgentMcp
    ? mcpServers.super_agent && typeof mcpServers.super_agent === 'object'
      ? mcpServers.super_agent.env && typeof mcpServers.super_agent.env === 'object'
        ? mcpServers.super_agent.env
        : {}
      : {}
    : {};

  const safeSid = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const histDir = path.join(os.tmpdir(), 'super-agent-deepseek-sdk');
  fs.mkdirSync(histDir, { recursive: true });
  const histPath = path.join(histDir, `${safeSid}.json`);

  let messages = [];
  if (cmd.providerSessionId && fs.existsSync(histPath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(histPath, 'utf8'));
      if (Array.isArray(loaded)) messages = loaded;
    } catch {
      messages = [];
    }
  }

  if (systemAppend) {
    if (messages.length > 0 && messages[0].role === 'system') {
      messages[0].content = systemAppend;
    } else {
      messages.unshift({ role: 'system', content: systemAppend });
    }
  }

  const promptText = String(cmd.prompt ?? '').trim() || '请查看附带的图片并分析。';
  const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : [];
  let userContent = promptText;
  const validImgs = attachments.filter(
    (a) => a && typeof a === 'object' && typeof a.filePath === 'string' && fs.existsSync(a.filePath),
  );
  if (validImgs.length > 0) {
    const parts = [];
    for (const att of validImgs) {
      const b64 = fs.readFileSync(att.filePath).toString('base64');
      const mime = String(att.mimeType ?? 'image/png');
      parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
    }
    parts.push({ type: 'text', text: promptText });
    userContent = parts;
  }

  messages.push({ role: 'user', content: userContent });

  const browserServer =
    mcpServers.browser && typeof mcpServers.browser === 'object' ? mcpServers.browser : null;
  const browserEnv =
    browserServer && browserServer.env && typeof browserServer.env === 'object' ? browserServer.env : null;
  const hasBrowserMcp = browserEnv !== null;

  const tools = hasSuperAgentMcp ? superAgentMcpTools() : workspaceTools(perm);
  const browserToolNames = new Set();
  if (hasBrowserMcp) {
    try {
      const browserTools = await fetchBrowserTools(browserEnv);
      for (const tool of browserTools) {
        const toolName = String(tool && tool.name ? tool.name : '').trim();
        if (!toolName) continue;
        browserToolNames.add(toolName);
        tools.push({
          type: 'function',
          function: {
            name: toolName,
            description: String(tool && tool.description ? tool.description : ''),
            parameters:
              tool && tool.inputSchema && typeof tool.inputSchema === 'object'
                ? tool.inputSchema
                : { type: 'object', properties: {} },
          },
        });
      }
    } catch {
      // Degrade gracefully: if the browser bridge is unavailable, keep the base tools.
    }
  }

  const defaultHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': DEFAULT_USER_AGENT,
    Authorization: `Bearer ${apiKey}`,
  };
  const headers = mergeHeaders(defaultHeaders, parseCustomHeaders(String(provider.customHeaders ?? ''), sessionId));
  // OpenCode Zen (`/zen/go`) routes each request by session id and otherwise
  // rejects the call with `400 MissingSessionID`; supply a stable default
  // unless the caller already provided one, so the SDK path works out of
  // the box.
  let hostname = base_url_hostname(baseUrl);
  if (hostname.includes('opencode.ai')) {
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'x-opencode-session')) {
      headers['x-opencode-session'] = safeSid;
    }
  }

  let totalIn = 0;
  let totalOut = 0;
  let finalAssistantText = '';

  try {
    for (let step = 0; step < 12; step++) {
      if (!isCurrentTurn(sessionId, turnToken)) return;

      const body = {
        model,
        messages,
        stream: true,
      };
      if (tools.length > 0) body.tools = tools;

      let turnText = '';
      const toolCallsAcc = new Map(); // index -> { id, name, arguments }

      let resp;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(180_000)]),
        });
      } catch (exc) {
        if (ctrl.signal.aborted || !isCurrentTurn(sessionId, turnToken)) return;
        throw exc;
      }

      if (resp.status >= 400) {
        const errBody = (await resp.text()).slice(0, 1000);
        emit({
          type: 'error',
          sessionId,
          code: 'API_ERROR',
          message: `HTTP ${resp.status}: ${errBody}`,
        });
        return;
      }

      const stream = Readable.fromWeb(resp.body);
      const sse = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const rawLine of sse) {
          if (!isCurrentTurn(sessionId, turnToken)) return;
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (dataStr === '[DONE]') break;
          let chunk;
          try {
            chunk = JSON.parse(dataStr);
          } catch {
            continue;
          }
          const usage = chunk.usage;
          if (usage && typeof usage === 'object') {
            totalIn += Math.trunc(Number(usage.prompt_tokens) || 0);
            totalOut += Math.trunc(Number(usage.completion_tokens) || 0);
          }
          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          if (choices.length === 0) continue;
          const delta = choices[0].delta && typeof choices[0].delta === 'object' ? choices[0].delta : {};
          const contentPiece = delta.content;
          if (typeof contentPiece === 'string' && contentPiece) {
            turnText += contentPiece;
            emit({ type: 'assistant_delta', sessionId, text: contentPiece });
          }
          const tcList = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
          for (const tc of tcList) {
            const idx = Number(tc.index ?? 0) || 0;
            let acc = toolCallsAcc.get(idx);
            if (!acc) {
              acc = { id: '', name: '', arguments: '' };
              toolCallsAcc.set(idx, acc);
            }
            if (tc.id) acc.id = String(tc.id);
            const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
            if (fn.name) acc.name += String(fn.name);
            if (fn.arguments) acc.arguments += String(fn.arguments);
          }
        }
      } finally {
        sse.close();
        stream.destroy();
      }

      if (toolCallsAcc.size === 0) {
        finalAssistantText = turnText;
        messages.push({ role: 'assistant', content: turnText });
        break;
      }

      const orderedIndices = Array.from(toolCallsAcc.keys()).sort((a, b) => a - b);
      const orderedTcs = orderedIndices.map((k) => toolCallsAcc.get(k));
      messages.push({
        role: 'assistant',
        content: turnText || null,
        tool_calls: orderedTcs.map((tc, i) => ({
          id: tc.id || `call_${i}`,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments || '{}' },
        })),
      });

      for (let i = 0; i < orderedTcs.length; i++) {
        const tc = orderedTcs[i];
        const callId = tc.id || `call_${i}`;
        const tName = tc.name;
        let tArgs;
        try {
          tArgs = JSON.parse(tc.arguments || '{}');
        } catch {
          tArgs = {};
        }
        const isBrowserTool = browserToolNames.has(tName);
        const displayTool = isBrowserTool
          ? `browser · ${tName}`
          : hasSuperAgentMcp
            ? `mcp · ${tName}`
            : tName;
        emit({
          type: 'tool_call',
          sessionId,
          callId,
          tool: displayTool,
          input: JSON.stringify(tArgs).slice(0, 300),
        });
        let out;
        let isErr;
        if (isBrowserTool) {
          [out, isErr] = await callBrowserTool(tName, tArgs, browserEnv);
        } else if (hasSuperAgentMcp) {
          [out, isErr] = await callSuperAgentControlPlane(tName, tArgs, mcpEnv);
        } else {
          [out, isErr] = await execWorkspaceTool(tName, tArgs, cwd);
        }
        emit({
          type: 'tool_result',
          sessionId,
          callId,
          output: String(out).slice(0, 2000),
          isError: isErr,
        });
        messages.push({ role: 'tool', tool_call_id: callId, content: String(out).slice(0, 8000) });
      }
    }

    fs.writeFileSync(histPath, JSON.stringify(messages.slice(-40)), 'utf8');

    const summary =
      finalAssistantText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l) || '本轮任务已执行完成。';
    emit({
      type: 'turn_completed',
      sessionId,
      providerSessionId: safeSid,
      text: finalAssistantText.trim() || summary.slice(0, 160),
      summary: summary.slice(0, 160),
      usage: { inputTokens: totalIn, outputTokens: totalOut, cacheReadTokens: 0, costUsd: null },
    });
  } catch (exc) {
    if (ctrl.signal.aborted || !isCurrentTurn(sessionId, turnToken)) return;
    emit({
      type: 'error',
      sessionId,
      code: 'SDK_ERROR',
      message: String(exc && exc.message !== undefined ? exc.message : exc),
    });
  } finally {
    const cur = activeTasks.get(sessionId);
    if (cur !== undefined && cur.token === turnToken) {
      activeTasks.delete(sessionId);
    }
  }
}

function base_url_hostname(baseUrl) {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl;
  }
}

/* ============================================================
   STDIN NDJSON LOOP
   ============================================================ */

function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch (exc) {
      emit({
        type: 'error',
        code: 'INVALID_JSON',
        message: String(exc && exc.message !== undefined ? exc.message : exc),
      });
      return;
    }

    const cmdType = cmd.type;
    if (cmdType === 'probe') {
      // SDK-only engine: probes always report the SDK path, even if a
      // legacy message still carries `mode = "cli"`.
      emit({
        type: 'probe_result',
        reqId: cmd.reqId ?? '',
        models: DEFAULT_DEEPSEEK_MODELS,
        cliStatus: { ok: true, binary: 'deepseek-sdk', message: 'DeepSeek SDK 模式就绪' },
        features: { resume: true, modelSwitchInSession: true, mcp: true },
        version: '0.1.0',
      });
    } else if (cmdType === 'run_turn') {
      // Legacy `mode == "cli"` messages fall back to the SDK path.
      runTurnSdk(cmd).catch(() => {
        // runTurnSdk handles its own errors; this guard only keeps an
        // unexpected pre-registration failure from crashing the process.
      });
    } else if (cmdType === 'compact_session') {
      const ev = {
        type: 'error',
        code: 'COMPACT_UNSUPPORTED',
        message: 'DeepSeek SDK 模式未提供原生会话压缩接口，无法安全压缩。',
      };
      if (cmd.sessionId !== undefined && cmd.sessionId !== null) ev.sessionId = cmd.sessionId;
      if (cmd.reqId !== undefined && cmd.reqId !== null) ev.reqId = cmd.reqId;
      emit(ev);
    } else if (cmdType === 'cancel') {
      const sid = cmd.sessionId;
      if (typeof sid === 'string') {
        terminateExistingTask(sid);
      }
    }
    // approval_response: no-op.
  });
}

main();
