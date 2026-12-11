/**
 * Super Agent cross-node browser MCP thin bridge.
 *
 * A minimal stdio JSON-RPC 2.0 MCP server with ZERO third-party dependencies.
 * It turns any Node 22 runtime (local control plane or remote node daemon) into
 * a thin client that drives the control plane's centralized local Chrome via
 * the internal REST bridge:
 *
 *   tools/list  -> GET  ${apiUrl}/api/internal/browser/tools?projectId=...
 *   tools/call  -> POST ${apiUrl}/api/internal/browser/call
 *
 * This file is compiled to `dist/browser-mcp-bridge.js` and shipped inside
 * `@super-agent/node-runtime` so both `apps/server` and `apps/node-daemon`
 * inherently own it — a remote Linux/Docker node needs no browser installed.
 *
 * Env:
 *   SUPER_AGENT_API_URL    control plane base URL (default http://127.0.0.1:4310)
 *   SUPER_AGENT_PROJECT_ID project whose hosted Chrome this session controls
 *
 * Wire framing: reads both Content-Length frames and newline-delimited JSON;
 * writes newline-delimited JSON (the MCP stdio convention used by the SDK and
 * harness clients).
 */
import process from 'node:process';

const API_URL = (process.env.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
const PROJECT_ID = process.env.SUPER_AGENT_PROJECT_ID || '';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpTextContent {
  type: 'text';
  text: string;
}

interface McpToolError {
  isError: true;
  content: McpTextContent[];
}

function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: JsonRpcRequest['id'], result: unknown): void {
  writeMessage({ jsonrpc: '2.0', id: id ?? null, result });
}

function replyError(id: JsonRpcRequest['id'], code: number, message: string, data?: unknown): void {
  writeMessage({
    jsonrpc: '2.0',
    id: id ?? null,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function mcpErrorText(text: string): McpToolError {
  return { isError: true, content: [{ type: 'text', text }] };
}

async function listTools(): Promise<unknown[]> {
  const url = `${API_URL}/api/internal/browser/tools?projectId=${encodeURIComponent(PROJECT_ID)}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`控制面返回 ${res.status}: ${text.slice(0, 500)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('控制面返回了非 JSON 响应');
  }
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray((data as { tools?: unknown[] }).tools)) {
    return (data as { tools: unknown[] }).tools;
  }
  return [];
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${API_URL}/api/internal/browser/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ projectId: PROJECT_ID, name, arguments: args }),
  });
  const text = await res.text();
  if (!res.ok) {
    return mcpErrorText(`浏览器桥接调用失败（${res.status}）：${text.slice(0, 500)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return mcpErrorText(text || '浏览器桥接返回了空响应');
  }
}

async function handleRequest(msg: JsonRpcRequest): Promise<void> {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (!method) return;

  if (method === 'initialize') {
    const protocolVersion =
      typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    reply(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'super-agent-browser', version: '0.1.0' },
    });
    return;
  }

  // Notifications carry no id and must not be answered.
  if (method === 'notifications/initialized' || method === 'initialized') return;

  if (method === 'ping') {
    reply(id, {});
    return;
  }

  if (method === 'tools/list') {
    try {
      reply(id, { tools: await listTools() });
    } catch (err) {
      replyError(id, -32603, err instanceof Error ? err.message : String(err));
    }
    return;
  }

  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!name) {
      replyError(id, -32602, '缺少工具名称 name');
      return;
    }
    try {
      reply(id, await callTool(name, args));
    } catch (err) {
      reply(id, mcpErrorText(err instanceof Error ? err.message : String(err)));
    }
    return;
  }

  replyError(id, -32601, `未支持的方法: ${method}`);
}

function handleLine(line: string): void {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(line) as JsonRpcRequest;
  } catch {
    replyError(null, -32700, 'JSON 解析失败');
    return;
  }
  void handleRequest(msg).catch((err) => {
    if (msg && msg.id !== undefined && msg.id !== null) {
      replyError(msg.id, -32603, err instanceof Error ? err.message : String(err));
    }
  });
}

/* ---------------- stdio framing (Content-Length + newline JSON) ---------------- */

let buffer = Buffer.alloc(0);

function drain(): void {
  for (;;) {
    const head = buffer.subarray(0, Math.min(buffer.length, 16)).toString('latin1').toLowerCase();
    if (head.startsWith('content-length')) {
      const sep = buffer.indexOf('\r\n\r\n');
      if (sep === -1) return; // header not fully received yet
      const header = buffer.subarray(0, sep).toString('latin1');
      const match = /content-length:\s*(\d+)/i.exec(header);
      if (!match) {
        buffer = buffer.subarray(sep + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = sep + 4;
      if (buffer.length < bodyStart + length) return; // body not fully received yet
      const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      buffer = buffer.subarray(bodyStart + length);
      handleLine(body);
      continue;
    }

    const newline = buffer.indexOf(0x0a);
    if (newline === -1) return;
    const line = buffer.subarray(0, newline).toString('utf8').trim();
    buffer = buffer.subarray(newline + 1);
    if (line) handleLine(line);
  }
}

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});
process.stdin.resume();
