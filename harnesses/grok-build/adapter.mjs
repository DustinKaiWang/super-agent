// Super Agent Harness Adapter for Grok Build (`grok` CLI).
//
// Zero-dependency Node >= 22 ESM adapter speaking the Super Agent stdio NDJSON
// protocol, cross-platform across Windows / Linux / macOS:
//
//   - Binary discovery: provider.cliPath -> GROK_CLI_PATH -> PATH -> ~/.grok/bin/grok(.exe)
//   - Headless turn:    grok -p <prompt> --output-format streaming-json
//   - Credential/URL:   injected via child env (XAI_API_KEY, GROK_BASE_URL, XAI_BASE_URL),
//                       never mutating global ~/.grok/config.toml.
//   - MCP servers:      isolated temporary JSON config cleaned up on exit.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';

const INSTALL_GUIDE =
  'macOS/Linux: `curl -fsSL https://x.ai/cli/install.sh | bash` | ' +
  'Windows: `irm https://x.ai/cli/install.ps1 | iex` | ' +
  'npm: `npm i -g @xai-official/grok`';

const LOGIN_GUIDE = '请运行 `grok login` 登录，或在配置中设置 API Key（`XAI_API_KEY`）。';

const DEFAULT_GROK_MODELS = [
  { id: 'grok-build', name: 'Grok Build', source: 'detected' },
  { id: 'grok-code-fast-1', name: 'Grok Code Fast 1', source: 'detected' },
  { id: 'grok-4-latest', name: 'Grok 4 Latest', source: 'detected' },
  { id: 'grok-4', name: 'Grok 4', source: 'detected' },
  { id: 'grok-4-fast-reasoning', name: 'Grok 4 Fast Reasoning', source: 'detected' },
];

// Keep argv safely under Windows CreateProcess's 32,767 UTF-16 code unit limit.
const WIN_PROMPT_ARGV_LIMIT = 24000;

/* ============================================================
   STDOUT NDJSON PROTOCOL & SMALL HELPERS
   ============================================================ */

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function excMessage(exc) {
  return String(exc && exc.message !== undefined ? exc.message : exc);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toInt(value) {
  const n = toFiniteNumber(value);
  return n !== null ? Math.trunc(n) : null;
}

function lookupEnv(name, env = process.env) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function expandEnvVars(value, env = process.env) {
  let out = String(value).replace(/%([^%]+)%/g, (m, name) => {
    const v = lookupEnv(name, env);
    return v === undefined ? m : v;
  });
  out = out.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, braced, plain) => {
    const v = lookupEnv(braced || plain, env);
    return v === undefined ? m : v;
  });
  return out;
}

function readRegistryPath(regKey) {
  try {
    const out = execFileSync('reg', ['query', regKey, '/v', 'Path'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const m = out.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im);
    if (!m) return null;
    return m[1].replace(/[\r\n]+$/, '');
  } catch {
    return null;
  }
}

function getFreshWindowsPath(env = process.env) {
  const cur = env.PATH || env.Path || '';
  if (!IS_WIN || env !== process.env) return cur;
  try {
    const parts = [];
    for (const regKey of [
      'HKCU\\Environment',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    ]) {
      const value = readRegistryPath(regKey);
      if (value && value.trim()) parts.push(expandEnvVars(value, env));
    }
    if (cur) parts.push(cur);
    const seen = new Set();
    const merged = [];
    for (const p of parts.join(';').split(';')) {
      const clean = p.trim();
      const key = clean.toLowerCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        merged.push(clean);
      }
    }
    return merged.join(';');
  } catch {
    return cur;
  }
}

/* ============================================================
   BINARY DISCOVERY
   ============================================================ */

function isExecutableFile(p, deps = {}) {
  const statSync = deps.statSync ?? fs.statSync;
  const platform = deps.platform ?? process.platform;
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (platform !== 'win32' && !(st.mode & 0o111)) return false;
    return true;
  } catch {
    return false;
  }
}

function whichSync(name, pathStr, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const pathMod = isWin ? path.win32 : path.posix;
  const dirs = String(pathStr || '')
    .split(sep)
    .filter((d) => d);

  let files;
  if (isWin) {
    const pathext = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .filter(Boolean);
    const lower = name.toLowerCase();
    const hasExt = pathext.some((ext) => lower.endsWith(ext.toLowerCase()));
    files = hasExt ? [name] : pathext.map((ext) => name + ext);
  } else {
    files = [name];
  }

  for (const dir of dirs) {
    for (const f of files) {
      const candidate = pathMod.join(dir, f);
      if (isExecutableFile(candidate, deps)) return candidate;
    }
  }
  return null;
}

function resolveGrokAuthPath(deps = {}) {
  const homedir = deps.homedir ?? os.homedir;
  const platform = deps.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  return pathMod.join(homedir(), '.grok', 'auth.json');
}

function detectGrokAuth(provider = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;

  const providerKey = String(provider?.apiKey ?? '').trim();
  if (providerKey) return { authenticated: true, source: 'provider.apiKey' };

  const envKey = String(lookupEnv('XAI_API_KEY', env) ?? '').trim();
  if (envKey) return { authenticated: true, source: 'XAI_API_KEY' };

  const authPath = resolveGrokAuthPath(deps);
  if (authPath && existsSync(authPath)) {
    return { authenticated: true, source: 'auth.json' };
  }

  return { authenticated: false, source: null };
}

/**
 * Locate the `grok` CLI executable.
 * Priority:
 *   1. provider.cliPath
 *   2. env.GROK_CLI_PATH
 *   3. PATH lookup (`grok`, on Windows `grok.exe` / `grok.cmd` / PATHEXT)
 *   4. Default install dir `~/.grok/bin/grok(.exe)`
 */
function findGrokBinary(cliPath, deps = {}) {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const isWin = platform === 'win32';
  const existsSync = deps.existsSync ?? fs.existsSync;
  const homedir = deps.homedir ?? os.homedir;
  const pathMod = isWin ? path.win32 : path.posix;
  const freshPath = deps.pathStr ?? getFreshWindowsPath(env);

  const explicit = String(cliPath ?? '').trim() || String(lookupEnv('GROK_CLI_PATH', env) ?? '').trim();
  if (explicit) {
    const custom = expandEnvVars(explicit, env);
    if (existsSync(custom)) return custom;
    const found = whichSync(custom, freshPath, deps);
    if (found) return found;
    return custom;
  }

  const names = isWin ? ['grok.exe', 'grok.cmd', 'grok'] : ['grok'];
  for (const name of names) {
    const found = whichSync(name, freshPath, deps);
    if (found) return found;
  }

  const home = homedir();
  const candidates = isWin
    ? [
        pathMod.join(home, '.grok', 'bin', 'grok.exe'),
        pathMod.join(home, '.grok', 'bin', 'grok.cmd'),
        ...(env.APPDATA ? [pathMod.join(env.APPDATA, 'npm', 'grok.cmd')] : []),
      ]
    : [pathMod.join(home, '.grok', 'bin', 'grok')];

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/* ============================================================
   WINDOWS .cmd/.bat SHIM RESOLUTION + SAFE SPAWN
   ============================================================ */

function parseCmdShim(shimPath) {
  let text;
  try {
    text = fs.readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(shimPath);
  const matches = [...text.matchAll(/"([^"\r\n]+\.m?js)"/gi)];
  if (matches.length === 0) return null;
  const rawTarget = matches[matches.length - 1][1];
  const target = rawTarget.replace(/^%(~?)dp0%?\\?/i, () => `${dir}${path.sep}`);
  if (!fs.existsSync(target)) return null;

  let prog = process.execPath;
  if (/"(?:%~?dp0%?\\)?node\.exe"/i.test(text)) {
    const candidate = path.join(dir, 'node.exe');
    if (fs.existsSync(candidate)) prog = candidate;
  }
  return { prog, script: target };
}

const SAFE_ARG_RE = /^[A-Za-z0-9_.:/-]+$/;
function quoteWinArg(arg) {
  const s = String(arg);
  if (s !== '' && SAFE_ARG_RE.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (const ch of s) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes) out += '\\'.repeat(backslashes * 2);
  return `${out}"`;
}

function buildBatchCommandLine(bin, args) {
  return [bin, ...args].map((t) => `"${String(t).replace(/"/g, '\\"')}"`).join(' ');
}

function prepareSpawn(binary, args, deps = {}) {
  const isWin = (deps.platform ?? process.platform) === 'win32';
  const shimParser = deps.parseCmdShim ?? parseCmdShim;
  if (isWin && /\.(cmd|bat)$/i.test(binary)) {
    const shim = shimParser(binary);
    if (shim) return { file: shim.prog, args: [shim.script, ...args], shell: false, windowsVerbatimArguments: false };
    const cmdLine = `"${buildBatchCommandLine(binary, args)}"`;
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { file: binary, args, shell: false, windowsVerbatimArguments: false };
}

function spawnProcess(binary, args, options = {}) {
  const spec = prepareSpawn(binary, args);
  return spawn(spec.file, spec.args, {
    ...options,
    shell: spec.shell,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    windowsHide: true,
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
  });
}

function runChildSync(binary, args, options = {}) {
  const spec = prepareSpawn(binary, args);
  return spawnSync(spec.file, spec.args, {
    ...options,
    shell: spec.shell,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    windowsHide: true,
  });
}

/* ============================================================
   TURN REGISTRY & TEMP MCP CLEANUP
   ============================================================ */

const activeTasks = new Map(); // sessionId -> { token, proc }
const pendingTempCleanups = new Set();
let exitHookAttached = false;
let turnSeq = 0;

function isCurrentTurn(sessionId, token) {
  const cur = activeTasks.get(sessionId);
  return cur !== undefined && cur.token === token;
}

function runTempCleanupsOnExit() {
  for (const dir of pendingTempCleanups) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  pendingTempCleanups.clear();
}

function registerTempDir(dir) {
  if (!dir) return;
  pendingTempCleanups.add(dir);
  if (!exitHookAttached) {
    process.on('exit', runTempCleanupsOnExit);
    exitHookAttached = true;
  }
}

function removeTempDir(dir) {
  if (!dir) return;
  pendingTempCleanups.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
  if (exitHookAttached && pendingTempCleanups.size === 0) {
    process.off('exit', runTempCleanupsOnExit);
    exitHookAttached = false;
  }
}

function writeTempMcpConfig(sessionId, mcpServers) {
  if (!isPlainObject(mcpServers)) return null;
  const normalized = {};
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (!isPlainObject(cfg)) continue;
    const cmd = String(cfg.command || '').trim();
    if (!cmd) continue;
    const entry = { command: cmd };
    if (Array.isArray(cfg.args)) entry.args = cfg.args.map((a) => String(a));
    if (isPlainObject(cfg.env)) {
      const envObj = {};
      for (const [k, v] of Object.entries(cfg.env)) envObj[k] = String(v);
      entry.env = envObj;
    }
    normalized[name] = entry;
  }
  if (Object.keys(normalized).length === 0) return null;

  const safeSid = String(sessionId || 'session').replace(/[^a-zA-Z0-9._-]/g, '_');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `super-agent-grok-mcp-${safeSid}-`));
  const configPath = path.join(tmpDir, 'mcp.json');
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: normalized }, null, 2), 'utf8');
  return { tmpDir, configPath };
}

function killProcessTree(proc) {
  if (!proc || proc.pid === undefined || proc.pid === null) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (IS_WIN) {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
      return;
    } catch {
      // fall through to plain kill
    }
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // already dead
  }
}

function terminateExistingTask(sessionId) {
  const prev = activeTasks.get(sessionId);
  activeTasks.delete(sessionId);
  if (prev) killProcessTree(prev.proc);
}

function terminateAllTasks() {
  for (const task of activeTasks.values()) killProcessTree(task.proc);
  activeTasks.clear();
}

/* ============================================================
   PROBE
   ============================================================ */

function probeGrok(provider = {}, deps = {}) {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const runSync = deps.runChildSync ?? runChildSync;
  const env = { ...(deps.env ?? process.env) };
  if (deps.env === undefined) env.PATH = getFreshWindowsPath(env);

  const binary = findGrokBinary(provider?.cliPath, deps);
  if (!binary || !existsSync(binary)) {
    return {
      cliStatus: {
        ok: false,
        binary: String(provider?.cliPath || lookupEnv('GROK_CLI_PATH', env) || 'grok'),
        message: `未检测到本机 grok CLI。请先安装（${INSTALL_GUIDE}），并${LOGIN_GUIDE}`,
      },
      models: DEFAULT_GROK_MODELS,
    };
  }

  const probeKey = String(provider?.apiKey ?? '').trim();
  if (probeKey) env.XAI_API_KEY = probeKey;

  let version;
  try {
    const verProc = runSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 10000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (verProc.error) throw verProc.error;
    const lines = `${verProc.stdout || verProc.stderr || ''}`.trim().split(/\r\n|\r|\n/);
    version = (lines[0] || '').trim() || 'installed';
    if ((verProc.status ?? -1) !== 0) {
      return {
        cliStatus: {
          ok: false,
          binary,
          message: `grok --version 失败: ${version}。${LOGIN_GUIDE}`,
        },
        models: DEFAULT_GROK_MODELS,
      };
    }
  } catch (exc) {
    return {
      cliStatus: {
        ok: false,
        binary,
        message: `无法执行 ${binary}: ${excMessage(exc)}`,
      },
      models: DEFAULT_GROK_MODELS,
    };
  }

  const auth = detectGrokAuth(provider, deps);
  const authNote = auth.authenticated
    ? `已认证 (${auth.source})`
    : `未检测到认证态，${LOGIN_GUIDE}`;

  return {
    cliStatus: {
      ok: true,
      binary,
      version,
      message: `Grok Build CLI 可用 (${version}) · ${authNote}`,
    },
    models: DEFAULT_GROK_MODELS,
  };
}

/* ============================================================
   PROMPT, PERMISSION & TOOL FORMATTING
   ============================================================ */

function buildPermissionArgs(permissionLevel) {
  const perm = String(permissionLevel || 'workspace-auto');
  if (perm === 'read-only') return ['--dontAsk'];
  return ['--always-approve'];
}

function buildTurnPrompt(cmd = {}, deps = {}) {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const parts = [];
  const providerSessionId = cmd.providerSessionId ? String(cmd.providerSessionId).trim() : '';
  const systemAppend = String(cmd.systemAppend ?? '').trim();

  // Inject systemAppend only on the first turn to preserve KV cache stability.
  if (systemAppend && !providerSessionId) {
    parts.push(`<system_instructions>\n${systemAppend}\n</system_instructions>`);
  }

  const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : [];
  const attLines = [];
  for (const att of attachments) {
    if (!isPlainObject(att)) continue;
    const fp = typeof att.filePath === 'string' ? att.filePath.trim() : '';
    if (!fp) continue;
    if (existsSync(fp)) {
      const label = att.name ? `${att.name}: ` : '';
      attLines.push(`- ${label}${fp}`);
    }
  }
  if (attLines.length > 0) {
    parts.push(`<attachments>\n${attLines.join('\n')}\n</attachments>`);
  }

  const userPrompt = String(cmd.prompt ?? '');
  if (userPrompt) parts.push(userPrompt);
  else if (attLines.length > 0) parts.push('请查看附带的文件/图片并分析。');

  return parts.join('\n\n');
}

function formatToolOutput(val) {
  if (val == null) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    const text = val
      .filter((part) => isPlainObject(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
    if (text) return text;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return '';
    }
  }
  if (isPlainObject(val)) {
    if (typeof val.message === 'string') return val.message;
    if (typeof val.output === 'string') return val.output;
    if (typeof val.stdout === 'string') return val.stdout;
    if (Array.isArray(val.content)) {
      const text = val.content
        .filter((part) => isPlainObject(part) && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
      if (text) return text;
    }
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return '';
    }
  }
  return String(val);
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isPlainObject(part) && (part.type === 'text' || part.type === 'output_text' || !part.type)) {
          return typeof part.text === 'string' ? part.text : '';
        }
        return '';
      })
      .join('');
  }
  return '';
}

function extractUsage(ev) {
  if (!isPlainObject(ev)) return null;
  const sources = [ev.usage, ev.stats, ev.metrics, ev].filter(isPlainObject);
  const out = {};
  let found = false;

  for (const u of sources) {
    for (const k of ['inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens']) {
      const n = toInt(u[k]);
      if (n !== null && out.inputTokens === undefined) {
        out.inputTokens = n;
        found = true;
      }
    }
    for (const k of ['outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens']) {
      const n = toInt(u[k]);
      if (n !== null && out.outputTokens === undefined) {
        out.outputTokens = n;
        found = true;
      }
    }
    for (const k of [
      'cacheReadTokens',
      'cached_tokens',
      'cachedTokens',
      'cached_input_tokens',
      'cache_read_input_tokens',
    ]) {
      const n = toInt(u[k]);
      if (n !== null && out.cacheReadTokens === undefined) {
        out.cacheReadTokens = n;
        found = true;
      }
    }
    for (const k of ['costUsd', 'cost_usd', 'total_cost_usd', 'totalCostUsd']) {
      const n = toFiniteNumber(u[k]);
      if (n !== null && out.costUsd === undefined) {
        out.costUsd = n;
        found = true;
      }
    }
  }
  return found ? out : null;
}

function extractSessionId(ev) {
  if (!isPlainObject(ev)) return null;
  for (const candidate of [
    ev.sessionId,
    ev.session_id,
    ev.threadId,
    ev.thread_id,
    isPlainObject(ev.session) ? ev.session.id : null,
    isPlainObject(ev.data) ? ev.data.sessionId ?? ev.data.session_id : null,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

const KNOWN_TOOL_KEY_MAP = {
  readToolCall: 'Read',
  writeToolCall: 'Write',
  editToolCall: 'Edit',
  shellToolCall: 'Bash',
  bashToolCall: 'Bash',
  grepToolCall: 'Grep',
  globToolCall: 'Glob',
  searchToolCall: 'Search',
  mcpToolCall: 'MCP',
};

function findNestedToolCall(obj) {
  if (!isPlainObject(obj)) return null;
  for (const [key, label] of Object.entries(KNOWN_TOOL_KEY_MAP)) {
    if (isPlainObject(obj[key])) {
      return { key, tool: label, payload: obj[key] };
    }
  }
  return null;
}

/**
 * Parse a single JSON event emitted by `grok --output-format streaming-json`.
 * Returns normalized actions without touching stdout directly so unit tests
 * can assert on parsed output.
 */
function parseStreamEvent(ev, state) {
  const actions = [];
  if (!isPlainObject(ev)) return actions;

  const sid = extractSessionId(ev);
  if (sid) state.providerSessionId = sid;

  const usage = extractUsage(ev);
  if (usage) {
    if (usage.inputTokens !== undefined) state.inputTokens = usage.inputTokens;
    if (usage.outputTokens !== undefined) state.outputTokens = usage.outputTokens;
    if (usage.cacheReadTokens !== undefined) state.cacheReadTokens = usage.cacheReadTokens;
    if (usage.costUsd !== undefined) state.costUsd = usage.costUsd;
  }

  const evType = String(ev.type ?? '').trim();
  const evTypeLower = evType.toLowerCase();

  // Explicit error event
  if (evTypeLower === 'error' || ev.is_error === true || ev.isError === true) {
    const errObj = ev.error;
    const msg = isPlainObject(errObj)
      ? String(errObj.message ?? errObj.error ?? JSON.stringify(errObj))
      : String(ev.message || errObj || 'Grok Build CLI 返回错误');
    const code = isPlainObject(errObj) && typeof errObj.code === 'string' ? errObj.code : 'GROK_ERROR';
    actions.push({ kind: 'error', code, message: msg });
    return actions;
  }

  // Tool call / result in Cursor/Grok `*ToolCall` format (nested or flat `ev.type`)
  const nestedTool =
    findNestedToolCall(ev) ||
    findNestedToolCall(ev.tool_call) ||
    (Object.prototype.hasOwnProperty.call(KNOWN_TOOL_KEY_MAP, evType)
      ? { key: evType, tool: KNOWN_TOOL_KEY_MAP[evType], payload: ev }
      : null);
  if (nestedTool) {
    const { tool, payload } = nestedTool;
    const callId = String(ev.call_id || ev.callId || ev.id || payload.id || `grok_${state.toolSeq++}`);
    const inputRaw = payload.args ?? payload.input ?? payload.command ?? payload.path ?? '';
    const inputStr = typeof inputRaw === 'string' ? inputRaw : JSON.stringify(inputRaw);
    const hasResult = payload.result !== undefined || payload.output !== undefined || ev.subtype === 'completed';

    if (!state.seenTools.has(callId)) {
      state.seenTools.add(callId);
      actions.push({ kind: 'activity', phase: 'tool_input', tool });
      actions.push({ kind: 'tool_call', callId, tool, input: inputStr.slice(0, 300) });
    }
    if (hasResult) {
      const resObj = payload.result !== undefined ? payload.result : payload.output;
      const isErr = Boolean(
        payload.error ||
          payload.is_error ||
          payload.isError ||
          (isPlainObject(resObj) && (resObj.error || resObj.rejected || resObj.success === false)),
      );
      actions.push({
        kind: 'tool_result',
        callId,
        output: formatToolOutput(payload.error ?? resObj).slice(0, 2000),
        isError: isErr,
      });
    }
    return actions;
  }

  // Generic tool_call / tool_use
  if (
    evTypeLower === 'tool_call' ||
    evTypeLower === 'tool_use' ||
    evTypeLower === 'function_call' ||
    evTypeLower === 'tool.call'
  ) {
    const tool = String(ev.tool || ev.name || ev.tool_name || (isPlainObject(ev.call) ? ev.call.name : '') || 'tool');
    const callId = String(ev.call_id || ev.callId || ev.id || ev.tool_use_id || `grok_${state.toolSeq++}`);
    const inputRaw = ev.input ?? ev.args ?? ev.arguments ?? ev.command ?? '';
    const inputStr = typeof inputRaw === 'string' ? inputRaw : JSON.stringify(inputRaw);
    if (!state.seenTools.has(callId)) {
      state.seenTools.add(callId);
      actions.push({ kind: 'activity', phase: 'tool_input', tool });
      actions.push({ kind: 'tool_call', callId, tool, input: inputStr.slice(0, 300) });
    }
    return actions;
  }

  // Generic tool_result
  if (
    evTypeLower === 'tool_result' ||
    evTypeLower === 'function_result' ||
    evTypeLower === 'tool.result'
  ) {
    const callId = String(ev.call_id || ev.callId || ev.id || ev.tool_use_id || `grok_${Math.max(0, state.toolSeq - 1)}`);
    const isErr = Boolean(ev.is_error || ev.isError || ev.error || (Number.isInteger(ev.exit_code) && ev.exit_code !== 0));
    const output = formatToolOutput(ev.error ?? ev.output ?? ev.result ?? ev.content);
    actions.push({
      kind: 'tool_result',
      callId,
      output: output.slice(0, 2000),
      isError: isErr,
    });
    return actions;
  }

  // Assistant text delta / streaming chunk
  if (
    evTypeLower === 'assistant_delta' ||
    evTypeLower === 'text_delta' ||
    evTypeLower === 'content_block_delta' ||
    evTypeLower === 'delta' ||
    evTypeLower === 'text'
  ) {
    const text =
      typeof ev.text === 'string'
        ? ev.text
        : isPlainObject(ev.delta) && typeof ev.delta.text === 'string'
          ? ev.delta.text
          : typeof ev.delta === 'string'
            ? ev.delta
            : extractTextFromContent(ev.content);
    if (text) {
      state.fullText += text;
      state.lastMessageText = text;
      actions.push({ kind: 'assistant_delta', text });
    }
    return actions;
  }

  // Full assistant / message event (may also embed tool_use blocks)
  if (evTypeLower === 'assistant' || evTypeLower === 'message' || evTypeLower === 'assistant_message') {
    const msgObj = isPlainObject(ev.message) ? ev.message : ev;
    const content = msgObj.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isPlainObject(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          state.fullText += block.text;
          state.lastMessageText = block.text;
          actions.push({ kind: 'assistant_delta', text: block.text });
        } else if (block.type === 'tool_use') {
          const tool = String(block.name || 'tool');
          const callId = String(block.id || `grok_${state.toolSeq++}`);
          const inputStr = typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {});
          if (!state.seenTools.has(callId)) {
            state.seenTools.add(callId);
            actions.push({ kind: 'activity', phase: 'tool_input', tool });
            actions.push({ kind: 'tool_call', callId, tool, input: inputStr.slice(0, 300) });
          }
        }
      }
      return actions;
    }
    const text = extractTextFromContent(content) || (typeof msgObj.text === 'string' ? msgObj.text : '');
    if (text) {
      state.fullText += text;
      state.lastMessageText = text;
      actions.push({ kind: 'assistant_delta', text });
    }
    return actions;
  }

  // Terminal result / turn completion event
  if (
    evTypeLower === 'result' ||
    evTypeLower === 'turn.completed' ||
    evTypeLower === 'turn_completed' ||
    evTypeLower === 'done' ||
    evTypeLower === 'completed'
  ) {
    const resultText =
      typeof ev.result === 'string'
        ? ev.result
        : typeof ev.text === 'string'
          ? ev.text
          : extractTextFromContent(ev.content);
    if (resultText && !state.fullText) {
      state.fullText = resultText;
      state.lastMessageText = resultText;
      actions.push({ kind: 'assistant_delta', text: resultText });
    }
    actions.push({ kind: 'turn_completed' });
    return actions;
  }

  return actions;
}

/* ============================================================
   TURN RUNNER (`grok -p <prompt> --output-format streaming-json`)
   ============================================================ */

function runTurn(cmd) {
  const sessionId = cmd && typeof cmd.sessionId === 'string' ? cmd.sessionId : null;
  if (!sessionId) return;

  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const binary = findGrokBinary(provider.cliPath);

  if (!binary || !fs.existsSync(binary)) {
    emit({
      type: 'error',
      sessionId,
      code: 'CLI_NOT_FOUND',
      message: `未检测到本机 grok CLI。请先安装（${INSTALL_GUIDE}），并${LOGIN_GUIDE}`,
    });
    return;
  }

  terminateExistingTask(sessionId);
  turnSeq += 1;
  const turnToken = turnSeq;

  let child = null;
  let mcpTempDir = null;
  let turnHandled = false;
  let stdinPrompt = null;
  const stderrLines = [];
  const state = {
    providerSessionId: cmd.providerSessionId ? String(cmd.providerSessionId).trim() : null,
    fullText: '',
    lastMessageText: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: null,
    seenTools: new Set(),
    toolSeq: 0,
  };

  const cleanupTemp = () => {
    if (mcpTempDir) {
      const dir = mcpTempDir;
      mcpTempDir = null;
      removeTempDir(dir);
    }
  };

  const emitTurnCompleted = () => {
    const summary = (
      state.lastMessageText.trim() ||
      state.fullText
        .split(/\r\n|\r|\n/)
        .map((l) => l.trim())
        .find((l) => l) ||
      '本轮任务已执行完成。'
    ).slice(0, 160);
    emit({
      type: 'turn_completed',
      sessionId,
      providerSessionId: state.providerSessionId ?? null,
      text: state.fullText.trim() || summary,
      summary,
      usage: {
        inputTokens: state.inputTokens,
        outputTokens: state.outputTokens,
        cacheReadTokens: state.cacheReadTokens,
        costUsd: state.costUsd,
      },
    });
  };

  try {
    const env = { ...process.env };
    env.PATH = getFreshWindowsPath(env);

    // Inject API key & base URL only into child env (never mutate ~/.grok/config.toml).
    const apiKey = String(provider.apiKey ?? '').trim();
    if (apiKey) env.XAI_API_KEY = apiKey;

    const baseUrl = String(provider.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (baseUrl) {
      env.GROK_BASE_URL = baseUrl;
      env.XAI_BASE_URL = baseUrl;
    }

    const prompt = buildTurnPrompt(cmd);
    const args = [];
    if (IS_WIN && prompt.length > WIN_PROMPT_ARGV_LIMIT) {
      args.push('-p', '-');
      stdinPrompt = prompt;
    } else {
      args.push('-p', prompt);
    }

    args.push('--output-format', 'streaming-json');

    let model = String(cmd.model ?? '').trim();
    if (model.endsWith('[1m]')) model = model.slice(0, -4);
    if (model) args.push('--model', model);

    const providerSessionId = cmd.providerSessionId ? String(cmd.providerSessionId).trim() : '';
    if (providerSessionId) args.push('--resume', providerSessionId);

    args.push(...buildPermissionArgs(cmd.permissionLevel));

    if (cmd.mcpServers) {
      const mcpCfg = writeTempMcpConfig(sessionId, cmd.mcpServers);
      if (mcpCfg) {
        mcpTempDir = mcpCfg.tmpDir;
        registerTempDir(mcpTempDir);
        args.push('--mcp-config', mcpCfg.configPath);
      }
    }

    const cwd = String(cmd.cwd ?? '') || process.cwd();
    child = spawnProcess(binary, args, { cwd, env });
  } catch (exc) {
    cleanupTemp();
    if (isCurrentTurn(sessionId, turnToken)) {
      emit({ type: 'error', sessionId, code: 'GROK_EXCEPTION', message: excMessage(exc) });
    }
    const cur = activeTasks.get(sessionId);
    if (cur !== undefined && cur.token === turnToken) activeTasks.delete(sessionId);
    return;
  }

  activeTasks.set(sessionId, { token: turnToken, proc: child });

  const cleanupRegistration = () => {
    const cur = activeTasks.get(sessionId);
    if (cur !== undefined && cur.token === turnToken) activeTasks.delete(sessionId);
  };

  const clearIn = (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
  };

  child.on('error', (exc) => {
    cleanupTemp();
    if (turnHandled || !isCurrentTurn(sessionId, turnToken)) return;
    turnHandled = true;
    cleanupRegistration();
    emit({ type: 'error', sessionId, code: 'GROK_EXCEPTION', message: excMessage(exc) });
  });

  if (child.stdin) {
    child.stdin.on('error', () => {
      // Ignore EPIPE when CLI exits early.
    });
    if (stdinPrompt !== null) child.stdin.write(stdinPrompt);
    child.stdin.end();
  }

  const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderrRl.on('line', (errLine) => {
    stderrLines.push(`${errLine}\n`);
    if (stderrLines.length > 40) stderrLines.shift();
    process.stderr.write(`[grok-build] ${errLine}\n`);
  });

  const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on('line', (rawLine) => {
    try {
      if (turnHandled || !isCurrentTurn(sessionId, turnToken)) return;
      const line = rawLine.trim();
      if (!line) return;

      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        // Degrade non-JSON plain text lines to assistant_delta without crashing.
        state.fullText += (state.fullText ? '\n' : '') + rawLine;
        state.lastMessageText = rawLine;
        emit({ type: 'assistant_delta', sessionId, text: rawLine });
        return;
      }

      const actions = parseStreamEvent(ev, state);
      for (const action of actions) {
        if (turnHandled) break;
        if (action.kind === 'assistant_delta') {
          emit({ type: 'assistant_delta', sessionId, text: action.text });
        } else if (action.kind === 'activity') {
          emit({ type: 'activity', sessionId, phase: action.phase, tool: action.tool });
        } else if (action.kind === 'tool_call') {
          emit({
            type: 'tool_call',
            sessionId,
            callId: action.callId,
            tool: action.tool,
            input: action.input,
          });
        } else if (action.kind === 'tool_result') {
          emit({
            type: 'tool_result',
            sessionId,
            callId: action.callId,
            output: action.output,
            isError: action.isError,
          });
        } else if (action.kind === 'error') {
          turnHandled = true;
          emit({ type: 'error', sessionId, code: action.code, message: action.message });
          killProcessTree(child);
          clearIn(3000, () => {});
          return;
        } else if (action.kind === 'turn_completed') {
          turnHandled = true;
          emitTurnCompleted();
          clearIn(10000, () => killProcessTree(child));
          return;
        }
      }
    } catch (exc) {
      if (isCurrentTurn(sessionId, turnToken)) {
        turnHandled = true;
        emit({ type: 'error', sessionId, code: 'GROK_EXCEPTION', message: excMessage(exc) });
        killProcessTree(child);
      }
    }
  });

  child.on('close', (code) => {
    stderrRl.close();
    cleanupTemp();
    const stillCurrent = isCurrentTurn(sessionId, turnToken);
    cleanupRegistration();
    if (turnHandled || !stillCurrent) return;
    turnHandled = true;

    const rc = code ?? -1;
    if (rc !== 0) {
      const errMsg = stderrLines.join('').trim() || `grok 进程退出码 ${rc}`;
      emit({ type: 'error', sessionId, code: 'CLI_EXIT_ERROR', message: errMsg.slice(-1500) });
      return;
    }

    emitTurnCompleted();
  });
}

/* ============================================================
   STDIN NDJSON LOOP
   ============================================================ */

function shutdown() {
  terminateAllTasks();
  runTempCleanupsOnExit();
  process.stdout.write('', () => process.exit(0));
}

function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch (exc) {
      emit({ type: 'error', code: 'INVALID_JSON', message: excMessage(exc) });
      return;
    }
    if (!isPlainObject(cmd)) {
      emit({ type: 'error', code: 'INVALID_JSON', message: 'Command must be a JSON object.' });
      return;
    }

    const cmdType = cmd.type;
    if (cmdType === 'probe') {
      const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
      const res = probeGrok(provider);
      emit({
        type: 'probe_result',
        reqId: cmd.reqId !== undefined ? cmd.reqId : '',
        models: res.models,
        cliStatus: res.cliStatus,
        features: { resume: true, modelSwitchInSession: true, mcp: true },
        version: res.cliStatus.version || '0.1.0',
      });
    } else if (cmdType === 'run_turn') {
      try {
        runTurn(cmd);
      } catch (exc) {
        emit({
          type: 'error',
          sessionId: typeof cmd.sessionId === 'string' ? cmd.sessionId : undefined,
          code: 'GROK_EXCEPTION',
          message: excMessage(exc),
        });
      }
    } else if (cmdType === 'compact_session') {
      emit({
        type: 'error',
        sessionId: cmd.sessionId ?? undefined,
        reqId: cmd.reqId ?? undefined,
        code: 'COMPACT_UNSUPPORTED',
        message: 'Grok Build CLI 无头模式暂不支持原生 /compact，无法安全触发并判定压缩结果。',
      });
    } else if (cmdType === 'cancel') {
      if (typeof cmd.sessionId === 'string') terminateExistingTask(cmd.sessionId);
    } else if (cmdType === 'approval_response') {
      // no-op
    } else if (cmdType === 'shutdown') {
      shutdown();
    }
  });

  rl.on('close', () => {
    terminateAllTasks();
    runTempCleanupsOnExit();
    const safety = setTimeout(() => process.exit(0), 3000);
    safety.unref();
  });
}

// Run the protocol loop only when executed directly (`node adapter.mjs`).
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    const norm = (p) => {
      const resolved = path.resolve(p);
      return IS_WIN ? resolved.toLowerCase() : resolved;
    };
    const selfPath = norm(fileURLToPath(import.meta.url));
    if (norm(process.argv[1]) === selfPath) return true;
    return norm(fs.realpathSync(process.argv[1])) === selfPath;
  } catch {
    return false;
  }
})();

if (isDirectRun) main();

export {
  DEFAULT_GROK_MODELS,
  buildPermissionArgs,
  buildTurnPrompt,
  detectGrokAuth,
  extractSessionId,
  extractUsage,
  findGrokBinary,
  formatToolOutput,
  parseCmdShim,
  parseStreamEvent,
  prepareSpawn,
  probeGrok,
  quoteWinArg,
  whichSync,
  writeTempMcpConfig,
};
