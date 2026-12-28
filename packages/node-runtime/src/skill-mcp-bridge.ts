/**
 * Super Agent cross-node skills MCP thin bridge.
 *
 * A minimal stdio JSON-RPC 2.0 MCP server with ZERO third-party dependencies.
 * It turns any Node 22 runtime (local control plane or remote node daemon) into
 * a thin client that reads the platform-managed Super Agent skills hosted on
 * the control plane via the internal REST bridge:
 *
 *   tools/list  -> static tool catalog (no network, instant handshake)
 *   read_skill  -> POST ${apiUrl}/api/internal/skills/read
 *   list_skills -> GET  ${apiUrl}/api/internal/skills/index?projectId=...&role=...
 *
 * This file is compiled to `dist/skill-mcp-bridge.js` and shipped inside
 * `@super-agent/node-runtime` so both `apps/server` and `apps/node-daemon`
 * inherently own it — any node can share the control plane's skills.
 *
 * Env:
 *   SUPER_AGENT_API_URL    control plane base URL (default http://127.0.0.1:4310)
 *   SUPER_AGENT_PROJECT_ID project whose skill catalog this session reads
 *   SUPER_AGENT_SKILL_ROLE role used to resolve the skill catalog ('commander' | 'operator')
 *
 * Wire framing: reads both Content-Length frames and newline-delimited JSON;
 * writes newline-delimited JSON (the MCP stdio convention used by the SDK and
 * harness clients).
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

let apiUrl = (process.env.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
const RUNTIME_FILE = (process.env.SUPER_AGENT_RUNTIME_FILE || '').trim();
const PROJECT_ID = process.env.SUPER_AGENT_PROJECT_ID || '';
const SKILL_ROLE = process.env.SUPER_AGENT_SKILL_ROLE === 'commander' ? 'commander' : 'operator';

const RECONNECTABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

function extractCauseDetail(err: unknown): { detail: string; codes: string[] } {
  const parts: string[] = [];
  const codes: string[] = [];
  if (!err || typeof err !== 'object') return { detail: '', codes };
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string' && record.code) codes.push(record.code);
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
        const label: string[] = [];
        if (typeof item.code === 'string' && item.code) {
          codes.push(item.code);
          label.push(item.code);
        }
        if (typeof item.address === 'string' && item.address) {
          label.push(item.port !== undefined ? `${item.address}:${String(item.port)}` : item.address);
        }
        if (label.length > 0) innerParts.push(label.join(' '));
        else if (typeof item.message === 'string' && item.message) innerParts.push(item.message);
      }
      if (innerParts.length > 0) parts.push(innerParts.join(', '));
    } else if (typeof c.message === 'string' && c.message) {
      parts.push(c.message);
    }
  }
  return { detail: parts.join('; '), codes };
}

function formatFetchError(err: unknown, method: string, url: string): string {
  const baseMessage = err instanceof Error ? err.message : String(err);
  const { detail } = extractCauseDetail(err);
  return detail ? `${baseMessage} (${detail}) [${method} ${url}]` : `${baseMessage} [${method} ${url}]`;
}

function isReconnectableError(err: unknown): boolean {
  const baseMessage = err instanceof Error ? err.message : String(err);
  if (/fetch failed/i.test(baseMessage)) return true;
  return extractCauseDetail(err).codes.some((code) => RECONNECTABLE_CODES.has(code));
}

function readDiscoveredApiUrl(): string | null {
  if (!RUNTIME_FILE) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8')) as { apiBaseUrl?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.apiBaseUrl !== 'string') return null;
    const normalized = parsed.apiBaseUrl.trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

async function fetchWithReconnect(
  method: 'GET' | 'POST',
  pathAndQuery: string,
  init?: RequestInit,
): Promise<Response> {
  const currentBase = apiUrl;
  const targetUrl = `${currentBase}${pathAndQuery}`;
  try {
    return await fetch(targetUrl, init);
  } catch (err) {
    if (isReconnectableError(err)) {
      const discovered = readDiscoveredApiUrl();
      if (discovered && discovered !== currentBase) {
        apiUrl = discovered;
        const retryUrl = `${discovered}${pathAndQuery}`;
        try {
          return await fetch(retryUrl, init);
        } catch (retryErr) {
          throw new Error(formatFetchError(retryErr, method, retryUrl), { cause: retryErr });
        }
      }
    }
    throw new Error(formatFetchError(err, method, targetUrl), { cause: err });
  }
}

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

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

const TOOL_CATALOG: McpToolDefinition[] = [
  {
    name: 'read_skill',
    description:
      'Read the full SKILL.md instructions (or an attached reference file) of a platform-managed Super Agent skill by name/id.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          description: 'Skill ID or name listed in <platform_skills>.',
        },
        file: {
          type: 'string',
          description: 'Optional relative path of an auxiliary file inside the skill directory.',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'list_skills',
    description:
      'List currently active platform-managed Super Agent skills for this session (id, name, description, attached files).',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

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

interface SkillIndexEntry {
  id: string;
  name: string;
  files: string[];
}

interface SkillIndexSnapshot {
  skillsDir: string;
  skills: SkillIndexEntry[];
}

/** Cached skill index: read_skill needs it to locate a skill's `scripts/` dir. */
let skillIndexPromise: Promise<SkillIndexSnapshot | null> | null = null;

function fetchSkillIndex(): Promise<SkillIndexSnapshot | null> {
  if (skillIndexPromise) return skillIndexPromise;
  const pathAndQuery = `/api/internal/skills/index?projectId=${encodeURIComponent(
    PROJECT_ID,
  )}&role=${encodeURIComponent(SKILL_ROLE)}`;
  skillIndexPromise = (async () => {
    try {
      const res = await fetchWithReconnect('GET', pathAndQuery, { headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        skillsDir?: unknown;
        skills?: unknown;
      } | null;
      if (!data || typeof data !== 'object') return null;
      const skillsDir = typeof data.skillsDir === 'string' ? data.skillsDir : '';
      const skills: SkillIndexEntry[] = [];
      if (Array.isArray(data.skills)) {
        for (const raw of data.skills) {
          if (!raw || typeof raw !== 'object') continue;
          const entry = raw as { id?: unknown; name?: unknown; files?: unknown };
          const id = typeof entry.id === 'string' ? entry.id : '';
          const displayName = typeof entry.name === 'string' ? entry.name : '';
          if (!id && !displayName) continue;
          const files = Array.isArray(entry.files)
            ? entry.files.filter((f): f is string => typeof f === 'string')
            : [];
          skills.push({ id: id || displayName, name: displayName || id, files });
        }
      }
      return { skillsDir, skills };
    } catch {
      return null;
    }
  })();
  return skillIndexPromise;
}

/**
 * Absolute `scripts/` directory of a skill, when it ships one.
 *
 * The control plane read endpoint answers with text only (no filesystem path),
 * so the bridge rebuilds it locally: the skill record's relative `files` list
 * proves a `scripts/` folder exists, and the candidate roots are this node's
 * own bundled-skills root plus the platform skillsDir reported by the index.
 * Only a directory that really exists on THIS node's filesystem is reported —
 * a remote node must never hand the model a path from another machine.
 */
async function resolveSkillScriptsDir(name: string): Promise<string | null> {
  const index = await fetchSkillIndex();
  if (!index) return null;
  const target = name.trim().toLowerCase();
  if (!target) return null;
  const skill = index.skills.find(
    (entry) => entry.id.toLowerCase() === target || entry.name.toLowerCase() === target,
  );
  if (!skill) return null;
  const hasScriptsFile = skill.files.some(
    (file) => file === 'scripts' || file.startsWith('scripts/'),
  );
  if (!hasScriptsFile) return null;

  const bundledRoot = (process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR || '').trim();
  const roots = [bundledRoot, index.skillsDir].filter((root) => root !== '');
  const dirNames = [skill.id, skill.name].filter((dir, i, arr) => dir !== '' && arr.indexOf(dir) === i);
  for (const root of roots) {
    for (const dirName of dirNames) {
      const candidate = path.join(root, dirName, 'scripts');
      try {
        if (fs.statSync(candidate).isDirectory()) return path.resolve(candidate);
      } catch {
        // keep probing the remaining roots
      }
    }
  }
  return null;
}

/** Append the `scriptsDir` hint to an MCP tool result (text-only payload). */
function withScriptsDirHint(result: unknown, scriptsDir: string | null): unknown {
  if (!scriptsDir) return result;
  if (!result || typeof result !== 'object') return result;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return result;
  return {
    ...(result as Record<string, unknown>),
    content: [
      ...content,
      {
        type: 'text',
        text: `scriptsDir（该技能脚本目录的绝对路径）：${scriptsDir}`,
      },
    ],
  };
}

async function readSkill(args: Record<string, unknown>): Promise<unknown> {
  const name = typeof args.name === 'string' ? args.name : '';
  if (!name) return mcpErrorText('read_skill 缺少必填参数 name');
  const file = typeof args.file === 'string' && args.file ? args.file : undefined;
  try {
    const res = await fetchWithReconnect('POST', '/api/internal/skills/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ projectId: PROJECT_ID, role: SKILL_ROLE, name, file }),
    });
    const text = await res.text();
    if (!res.ok) {
      return mcpErrorText(`技能读取失败（${res.status}）：${text.slice(0, 500)}`);
    }
    let parsed: unknown;
    try {
      // The control plane already answers with an MCP tool result
      // ({ content, isError? }) — forward it, only appending the scripts hint.
      parsed = JSON.parse(text);
    } catch {
      return mcpErrorText(text || '技能桥接返回了空响应');
    }
    if (parsed && typeof parsed === 'object' && (parsed as { isError?: unknown }).isError === true) {
      return parsed;
    }
    const scriptsDir = await resolveSkillScriptsDir(name);
    return withScriptsDirHint(parsed, scriptsDir);
  } catch (err) {
    return mcpErrorText(`技能读取请求失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function listSkills(): Promise<unknown> {
  const pathAndQuery = `/api/internal/skills/index?projectId=${encodeURIComponent(
    PROJECT_ID,
  )}&role=${encodeURIComponent(SKILL_ROLE)}`;
  try {
    const res = await fetchWithReconnect('GET', pathAndQuery, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) {
      return mcpErrorText(`技能列表获取失败（${res.status}）：${text.slice(0, 500)}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return mcpErrorText('技能桥接返回了非 JSON 响应');
    }
    // Surface the Super Agent exclusive skills directory so new skills are
    // installed where the platform auto-discovers them (never host-only dirs).
    const skillsDir =
      data && typeof data === 'object' && typeof (data as { skillsDir?: unknown }).skillsDir === 'string'
        ? (data as { skillsDir: string }).skillsDir
        : '';
    const installHint = skillsDir
      ? `Super Agent 专属技能安装目录：${skillsDir}。新增/安装 Skill 必须写入 ${skillsDir}/<skill-name>/SKILL.md；~/.agents/skills 与 ~/.claude/skills 为只读外部源，禁止仅安装到那里。`
      : '新增/安装 Skill 必须写入 Super Agent 专属技能目录（skillsDir）下的 <skill-name>/SKILL.md；~/.agents/skills 与 ~/.claude/skills 为只读外部源。';
    return {
      content: [
        { type: 'text', text: JSON.stringify(data, null, 2) },
        { type: 'text', text: installHint },
      ],
    };
  } catch (err) {
    return mcpErrorText(`技能列表请求失败：${err instanceof Error ? err.message : String(err)}`);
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
      serverInfo: { name: 'super-agent-skills', version: '0.1.0' },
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
    // Static catalog: no network round-trip so MCP handshakes stay instant.
    reply(id, { tools: TOOL_CATALOG });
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
    if (name === 'read_skill') {
      reply(id, await readSkill(args));
      return;
    }
    if (name === 'list_skills') {
      reply(id, await listSkills());
      return;
    }
    reply(id, mcpErrorText(`未知工具: ${name}`));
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
