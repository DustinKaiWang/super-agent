// Super Agent Harness Adapter for OpenAI Codex (`codex` CLI).
//
// Zero-dependency Node >= 22 ESM port of adapter.py — same stdin/stdout NDJSON
// protocol, behavior parity:
//
//   - mode = "cli": invokes local `codex exec --json` reusing host login (`~/.codex/`).
//   - mode = "sdk": runs `codex exec --json` with an isolated per-session
//     `CODEX_HOME`, `OPENAI_API_KEY`, and `OPENAI_BASE_URL` so host `~/.codex/`
//     is never touched.
//
// Windows hardening over the Python original:
//   - `.cmd`/`.bat` shims cannot be spawned directly (Node raises EINVAL).
//     npm cmd-shims are parsed to their underlying node script and spawned
//     with plain argv (no cmd.exe in the loop, so no escaping hazards); the
//     rare unparseable shim falls back to cmd.exe with per-argument quoting.
//   - `child.on('error')` is always wired so spawn failures surface as
//     protocol errors instead of uncaught exceptions.
//   - `cancel` / new-turn preemption kills the whole child process tree
//     (`taskkill /T /F` on Windows).

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';

const DEFAULT_CODEX_MODELS = [
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', source: 'detected' },
  { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', source: 'detected' },
  { id: 'gpt-5.1-codex-max', name: 'GPT-5.1 Codex Max', source: 'detected' },
  { id: 'o3', name: 'o3', source: 'detected' },
  { id: 'o4-mini', name: 'o4-mini', source: 'detected' },
  { id: 'gpt-4.1', name: 'GPT-4.1', source: 'detected' },
];

// Unified reasoning-effort tiers for `run_turn.reasoningEffort`. Codex CLI's
// `model_reasoning_effort` accepts 'minimal' | 'low' | 'medium' | 'high' |
// 'xhigh'; the unified 'max' tier maps onto Codex's 'xhigh'. Unknown values
// are ignored silently (the model default applies).
const REASONING_EFFORT_MAP = new Map([
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['max', 'xhigh'],
  ['minimal', 'minimal'],
  ['xhigh', 'xhigh'],
]);

// Auto-compaction token threshold (aligned with Antigravity's 120K). Codex
// parses `model_auto_compact_token_limit` as a TOML i64, so it must be an
// unquoted integer in both config.toml and `-c` overrides.
const DEFAULT_AUTO_COMPACT_TOKENS = 120000;

// Resolve the threshold: an explicit `provider.autoCompactTokens` (finite
// positive number) wins; otherwise fall back to env, where
// CODEX_AUTO_COMPACT_TOKENS takes precedence over
// SUPER_AGENT_AUTO_COMPACT_TOKENS, else the 120000 default. `0` disables
// injection (returns null); invalid or negative values fall back to default.
function resolveProviderAutoCompactTokens(provider) {
  const tokens = provider && typeof provider === 'object' ? provider.autoCompactTokens : undefined;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  return Math.floor(tokens);
}

function resolveAutoCompactTokens(env = process.env, provider = null) {
  const fromProvider = resolveProviderAutoCompactTokens(provider);
  if (fromProvider !== null) return fromProvider;
  let raw;
  for (const key of ['CODEX_AUTO_COMPACT_TOKENS', 'SUPER_AGENT_AUTO_COMPACT_TOKENS']) {
    let value;
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      value = env[key];
    } else {
      const lower = key.toLowerCase();
      for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === lower) {
          value = v;
          break;
        }
      }
    }
    if (value !== undefined && String(value).trim() !== '') {
      raw = String(value).trim();
      break;
    }
  }
  if (raw === undefined) return DEFAULT_AUTO_COMPACT_TOKENS;
  if (!/^[+-]?\d+$/.test(raw)) return DEFAULT_AUTO_COMPACT_TOKENS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return DEFAULT_AUTO_COMPACT_TOKENS;
  if (n === 0) return null;
  return n;
}

const nativeSandboxSupportCache = new Map();
const injectedSandboxSupportCaches = new WeakMap();
const WINDOWS_SANDBOX_BLOCKED_REASON = 'windows-sandbox-blocked-by-policy';
const LINUX_USERNS_UNAVAILABLE_REASON = 'linux-userns-unavailable';

// Detect whether Codex's native sandbox can actually run on this host.
// Windows rejects native workspace-write/read-only execution under
// `approval_policy="never"` with `blocked by policy`; Linux containers without
// unprivileged user namespaces fail in bwrap. The Linux probe is cached so it
// runs at most once per process, while SUPER_AGENT_CODEX_FORCE_SANDBOX=1 lets
// operators force the native path (for diagnostics or hosts with extra setup).
function detectCodexNativeSandboxSupport(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const readFile = deps.readFileSync ?? fs.readFileSync;
  const runSpawnSync = deps.spawnSync ?? spawnSync;

  if (String(env?.SUPER_AGENT_CODEX_FORCE_SANDBOX ?? '').trim() === '1') {
    return { supported: true, reason: null };
  }

  if (platform === 'win32') {
    return { supported: false, reason: WINDOWS_SANDBOX_BLOCKED_REASON };
  }

  if (platform !== 'linux') {
    return { supported: true, reason: null };
  }

  let cache = deps.cache;
  if (!cache) {
    const hasInjectedDeps =
      deps.platform !== undefined ||
      deps.env !== undefined ||
      deps.readFileSync !== undefined ||
      deps.spawnSync !== undefined;
    if (hasInjectedDeps) {
      cache = injectedSandboxSupportCaches.get(deps);
      if (!cache) {
        cache = new Map();
        injectedSandboxSupportCaches.set(deps, cache);
      }
    } else {
      cache = nativeSandboxSupportCache;
    }
  }

  const cached = cache.get('linux');
  if (cached) return cached;

  let maxUserNamespaces;
  try {
    maxUserNamespaces = String(readFile('/proc/sys/user/max_user_namespaces', 'utf8')).trim();
  } catch {
    // Missing or unreadable /proc entry: fall through to the runtime probe.
  }

  let result;
  if (maxUserNamespaces === '0') {
    result = { supported: false, reason: LINUX_USERNS_UNAVAILABLE_REASON };
  } else {
    let probe = null;
    let probeError = null;
    try {
      probe = runSpawnSync('unshare', ['--user', 'true'], {
        timeout: 1000,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (exc) {
      probeError = exc;
    }

    const errorCode = String(probeError?.code ?? probe?.error?.code ?? '');
    let supported;
    if (errorCode === 'ENOENT') {
      // `unshare` itself is absent; that does not prove user namespaces are
      // unavailable, so avoid falsely downgrading sandboxed workspaces.
      supported = true;
    } else if (probeError || probe?.error) {
      supported = false;
    } else {
      supported = probe?.status === 0;
    }
    result = supported
      ? { supported: true, reason: null }
      : { supported: false, reason: LINUX_USERNS_UNAVAILABLE_REASON };
  }

  cache.set('linux', result);
  return result;
}

function buildPermissionArgs(permissionLevel, options = {}) {
  const isResume = Boolean(options.isResume);
  const sandboxSupport = options.sandboxSupport ?? null;
  const perm = String(permissionLevel || 'workspace-auto');

  if (perm === 'full-auto') {
    return { args: ['--dangerously-bypass-approvals-and-sandbox'], warning: null, error: null };
  }

  const supported = sandboxSupport?.supported === true;
  if (perm === 'read-only') {
    if (!supported) {
      const reason = sandboxSupport?.reason || 'native-sandbox-unavailable';
      return {
        args: [],
        warning: null,
        error:
          `当前宿主不支持 Codex 原生 read-only 沙箱（原因: ${reason}），已拒绝启动以免静默降级为可写。` +
          "请显式使用 permissionLevel: 'workspace-auto'，或改用支持只读模式的 Harness（如 Claude Code）" +
          '或支持原生沙箱的节点。',
      };
    }
    return {
      args: isResume
        ? ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
        : ['-s', 'read-only', '-c', 'approval_policy="never"'],
      warning: null,
      error: null,
    };
  }

  if (sandboxSupport?.supported === false) {
    const reason = sandboxSupport?.reason || 'native-sandbox-unavailable';
    return {
      args: ['--dangerously-bypass-approvals-and-sandbox'],
      warning:
        `workspace-auto 在当前宿主不支持 Codex 原生沙箱（原因: ${reason}），` +
        '已自动降级为 --dangerously-bypass-approvals-and-sandbox；' +
        '写边界由 Super Agent 的 git worktree / 影子仓 / Docker 隔离保障。',
      error: null,
    };
  }

  return {
    args: isResume
      ? ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']
      : ['-s', 'workspace-write', '-c', 'approval_policy="never"'],
    warning: null,
    error: null,
  };
}

function resolveTurnPermission(cmd, deps = {}) {
  const isResume = Boolean(cmd?.providerSessionId);
  const permissionLevel = String(cmd?.permissionLevel || 'workspace-auto');
  const sandboxSupport =
    permissionLevel === 'full-auto' ? null : detectCodexNativeSandboxSupport(deps);
  const plan = buildPermissionArgs(permissionLevel, { isResume, sandboxSupport });
  return { permissionLevel, isResume, sandboxSupport, ...plan };
}

function appendSandboxRuntimeHint(message) {
  const text = String(message ?? '');
  if (!text || text.includes('根因提示：')) return text;
  const lower = text.toLowerCase();
  if (lower.includes('blocked by policy')) {
    return (
      `${text}\n根因提示：Codex 原生沙箱被宿主策略拦截（Windows 常见）。` +
      '若设置了 SUPER_AGENT_CODEX_FORCE_SANDBOX=1，请移除并改用 workspace-auto 自动降级；' +
      '否则请调整宿主策略或切换到支持原生沙箱的环境。'
    );
  }
  if (lower.includes('bwrap') && lower.includes('no permissions to create a new namespace')) {
    return (
      `${text}\n根因提示：当前 Linux 宿主/容器缺少非特权 user namespace，Codex bwrap 沙箱无法启动。` +
      '请启用非特权 userns，或移除 SUPER_AGENT_CODEX_FORCE_SANDBOX=1 并改用 workspace-auto 自动降级。'
    );
  }
  return text;
}

/* ============================================================
   STDOUT NDJSON PROTOCOL
   ============================================================ */

// Node's event loop serializes writes, so a single process.stdout.write per
// event is atomic — equivalent to the Python stdout lock.
function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function excMessage(exc) {
  return String(exc && exc.message !== undefined ? exc.message : exc);
}

/* ============================================================
   WINDOWS PATH DISCOVERY (fresh PATH from registry)
   ============================================================ */

function expandEnvVars(value) {
  let out = String(value).replace(/%([^%]+)%/g, (m, name) => {
    const v = lookupEnv(name);
    return v === undefined ? m : v;
  });
  if (!IS_WIN) {
    out = out.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, braced, plain) => {
      const v = lookupEnv(braced || plain);
      return v === undefined ? m : v;
    });
  }
  return out;
}

function lookupEnv(name) {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) return process.env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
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

function getFreshWindowsPath() {
  const cur = process.env.PATH || '';
  if (!IS_WIN) return cur;
  try {
    const parts = [];
    for (const regKey of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
      const value = readRegistryPath(regKey);
      if (value && value.trim()) parts.push(expandEnvVars(value));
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
   CODEX BINARY DISCOVERY
   ============================================================ */

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (!IS_WIN && !(st.mode & 0o111)) return false;
    return true;
  } catch {
    return false;
  }
}

// shutil.which equivalent (PATHEXT-aware on Windows).
function whichSync(name, pathStr) {
  const dirs = String(pathStr || '')
    .split(IS_WIN ? ';' : ':')
    .filter((d) => d);
  let files;
  if (IS_WIN) {
    const pathext = String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const lower = name.toLowerCase();
    const hasExt = pathext.some((ext) => lower.endsWith(ext.toLowerCase()));
    files = hasExt ? [name] : pathext.map((ext) => name + ext);
  } else {
    files = [name];
  }
  for (const dir of dirs) {
    for (const f of files) {
      const candidate = path.join(dir, f);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function findCodexBinary(cliPath) {
  const freshPath = getFreshWindowsPath();
  if (cliPath && String(cliPath).trim()) {
    const custom = expandEnvVars(String(cliPath).trim());
    if (fs.existsSync(custom)) return custom;
    const found = whichSync(custom, freshPath);
    if (found) return found;
    return custom;
  }

  const names = IS_WIN ? ['codex.cmd', 'codex.exe', 'codex'] : ['codex'];
  for (const name of names) {
    const found = whichSync(name, freshPath);
    if (found) return found;
  }

  if (IS_WIN) {
    const candidates = [];
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'codex', 'codex.exe'));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, '.local', 'bin', 'codex.exe'));
    }
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return null;
}

/* ============================================================
   WINDOWS .cmd/.bat SHIM RESOLUTION + SAFE SPAWN
   ============================================================ */

// Parse an npm cmd-shim (`"%~dp0\node.exe" "%~dp0\...\codex.js" %*`) into its
// underlying node executable + script so the child can be spawned with a
// plain argv array — no cmd.exe, no shell escaping.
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
  // npm cmd-shims reference the target as `%~dp0\script` (no closing `%`):
  // `%~dp0` is the batch arg-0 modifier, so only an optional stray `%` follows.
  const target = rawTarget.replace(/^%(~?)dp0%?\\?/i, () => `${dir}${path.sep}`);
  if (!fs.existsSync(target)) return null;

  let prog = process.execPath;
  if (/"(?:%~?dp0%?\\)?node\.exe"/i.test(text)) {
    const candidate = path.join(dir, 'node.exe');
    if (fs.existsSync(candidate)) prog = candidate;
  }
  return { prog, script: target };
}

// MSVCRT list2cmdline rules (what CommandLineToArgvW consumers such as node /
// codex.exe expect). Args without spaces/quotes/metachars stay bare; everything
// else is wrapped in double quotes with embedded quotes escaped and trailing
// backslashes doubled.
// Backslashes are excluded so trailing-backslash args get quoted with their
// backslashes doubled (list2cmdline rule 3).
const SAFE_ARG_RE = /^[A-Za-z0-9_.:/-]+$/;
function quoteWinArg(arg) {
  if (arg !== '' && SAFE_ARG_RE.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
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

// `.cmd`/`.bat` cannot be spawned directly (Node raises EINVAL): resolve the
// shim to its node script, else fall back to cmd.exe with pre-quoted args.
function prepareSpawn(binary, args) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(binary)) {
    const shim = parseCmdShim(binary);
    if (shim) return { file: shim.prog, args: [shim.script, ...args], shell: false };
    return { file: binary, args: args.map(quoteWinArg), shell: true };
  }
  return { file: binary, args, shell: false };
}

function spawnProcess(binary, args, options = {}) {
  const spec = prepareSpawn(binary, args);
  return spawn(spec.file, spec.args, {
    ...options,
    shell: spec.shell,
    windowsHide: true,
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
  });
}

function runChildSync(binary, args, options = {}) {
  const spec = prepareSpawn(binary, args);
  return spawnSync(spec.file, spec.args, {
    ...options,
    shell: spec.shell,
    windowsHide: true,
  });
}

/* ============================================================
   TURN REGISTRY (cancel / preemption / process-tree cleanup)
   ============================================================ */

const activeTasks = new Map(); // sessionId -> { token, proc }
let turnSeq = 0;

function isCurrentTurn(sessionId, token) {
  const cur = activeTasks.get(sessionId);
  return cur !== undefined && cur.token === token;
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
   MODEL CATALOG DISCOVERY (`codex debug models`)
   ============================================================ */

function discoverCodexModels(binary, env) {
  let proc;
  try {
    proc = runChildSync(binary, ['debug', 'models'], {
      encoding: 'utf8',
      timeout: 8000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (exc) {
    return [DEFAULT_CODEX_MODELS, `fallback:spawn:${(exc && exc.code) || 'Error'}`];
  }
  if (proc.error) {
    if (proc.error.code === 'ETIMEDOUT') return [DEFAULT_CODEX_MODELS, 'fallback:timeout'];
    return [DEFAULT_CODEX_MODELS, `fallback:spawn:${proc.error.code || 'Error'}`];
  }
  const rc = proc.status ?? -1;
  if (rc !== 0) return [DEFAULT_CODEX_MODELS, `fallback:exit${rc}`];

  let text = String(proc.stdout || '').trim();
  if (!text) return [DEFAULT_CODEX_MODELS, 'fallback:empty'];
  // Tolerate stray log lines around the JSON payload.
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) text = text.slice(start, end + 1);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [DEFAULT_CODEX_MODELS, 'fallback:parse'];
  }
  const raw = data && typeof data === 'object' && !Array.isArray(data) ? data.models : data;
  if (!Array.isArray(raw)) return [DEFAULT_CODEX_MODELS, 'fallback:shape'];

  const models = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const slug = String(item.slug || item.id || '').trim();
    if (!slug || seen.has(slug)) continue;
    const visibility = item.visibility;
    if (typeof visibility === 'string' && visibility.trim() && visibility.trim() !== 'list') continue;
    seen.add(slug);
    const name = String(item.display_name || item.name || slug).trim() || slug;
    models.push({ id: slug, name, source: 'detected' });
  }

  if (models.length === 0) return [DEFAULT_CODEX_MODELS, 'fallback:empty-list'];
  return [models, `catalog:${models.length}`];
}

/* ============================================================
   PROBE
   ============================================================ */

function probeCodex(provider) {
  const mode = provider.mode || 'cli';
  const binary = findCodexBinary(provider.cliPath);
  if (!binary || !fs.existsSync(binary)) {
    return {
      cliStatus: {
        ok: false,
        binary: provider.cliPath || 'codex',
        message: '未检测到本机 codex CLI。请先安装 `npm i -g @openai/codex` 并在终端完成登录，或填写 codex 路径。',
      },
      models: DEFAULT_CODEX_MODELS,
    };
  }

  const env = { ...process.env };
  env.PATH = getFreshWindowsPath();
  // In SDK mode there is no host `codex login`, so pass the configured key
  // through to `codex debug models` as well.
  if (mode === 'sdk') {
    const probeKey = String(provider.apiKey ?? '').trim();
    if (probeKey) env.OPENAI_API_KEY = probeKey;
  }

  let version;
  try {
    const verProc = runChildSync(binary, ['--version'], {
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
        cliStatus: { ok: false, binary, message: `codex --version 失败: ${version}` },
        models: DEFAULT_CODEX_MODELS,
      };
    }
  } catch (exc) {
    return {
      cliStatus: { ok: false, binary, message: `无法执行 ${binary}: ${excMessage(exc)}` },
      models: DEFAULT_CODEX_MODELS,
    };
  }

  const [models, modelSource] = discoverCodexModels(binary, env);
  return {
    cliStatus: {
      ok: true,
      binary,
      version,
      message:
        `Codex CLI 可用 (${version})` +
        (mode === 'sdk' ? ' · 独立 SDK 隔离模式' : ' · 复用本机登录态') +
        ` · 模型源:${modelSource}`,
    },
    models,
  };
}

/* ============================================================
   -c CONFIG FLAGS
   ============================================================ */

function tomlStr(val) {
  return JSON.stringify(val);
}

// Parse a newline-separated `Key: Value` header block, expanding the
// `{{session_id}}` template (parity with the claude-code / deepseek harnesses).
function parseCustomHeaders(raw, sessionId) {
  const out = {};
  if (!raw) return out;
  const expanded = String(raw).replace(/\{\{\s*session_id\s*\}\}/g, sessionId ?? '');
  for (const line of expanded.split(/\r?\n/)) {
    const m = line.trim().match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (m && m[1]) out[m[1]] = m[2];
  }
  return out;
}

function buildMcpConfigFlags(mcpServers) {
  const flags = [];
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) return flags;
  for (const [srvName, cfg] of Object.entries(mcpServers)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const safeName = String(srvName).replace(/[^a-zA-Z0-9_-]/g, '_');
    const cmdBin = String(cfg.command || '');
    if (!cmdBin) continue;
    flags.push('-c', `mcp_servers.${safeName}.command=${tomlStr(cmdBin)}`);
    if (Array.isArray(cfg.args)) {
      const arr = `[${cfg.args.map((a) => tomlStr(String(a))).join(', ')}]`;
      flags.push('-c', `mcp_servers.${safeName}.args=${arr}`);
    }
    const envMap = cfg.env;
    if (envMap && typeof envMap === 'object' && !Array.isArray(envMap)) {
      for (const [ek, ev] of Object.entries(envMap)) {
        flags.push('-c', `mcp_servers.${safeName}.env.${ek}=${tomlStr(String(ev))}`);
      }
    }
    // Super Agent injects its own control-plane MCP. Under the default
    // `approval_policy="never"` sandbox these calls would otherwise be blocked
    // with `requires approval, policy never`; approve this server's tools while
    // keeping the filesystem sandbox in force.
    flags.push('-c', `mcp_servers.${safeName}.default_tools_approval_mode="approve"`);
  }
  return flags;
}

// Coerce the various shapes Codex emits for tool `result` / `error` into
// readable text. JavaScript objects must never reach `String()` (that yields
// `[object Object]`), so objects are unwrapped (message / MCP content) or
// JSON-serialized.
function formatToolOutput(val) {
  if (val == null) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    const text = val
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
    if (text) return text;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return '';
    }
  }
  if (typeof val === 'object') {
    if (typeof val.message === 'string') return val.message;
    if (Array.isArray(val.content)) {
      const text = val.content
        .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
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

/* ============================================================
   SDK ISOLATED CODEX_HOME CREDENTIAL HYGIENE
   ============================================================ */

// SDK mode seeds a plaintext `auth.json` into a per-session isolated CODEX_HOME
// under os.tmpdir() (see runTurn). Leaving that file behind would keep the API
// key on disk after the turn, so it is scrubbed once the turn ends (normal
// completion, error, cancel/abort) and again from a one-shot process exit hook
// for paths where `close` never fires (shutdown / hard exit). The session
// directory itself is preserved so `codex exec resume` keeps working, and every
// deletion is confined to the adapter-owned SDK root so the host
// `~/.codex/auth.json` used by CLI mode can never be touched.

// codexHome -> token of the turn that currently owns the seed in that dir.
// Turns for the same sessionId share one isolated CODEX_HOME, so a preempted
// turn's `close` must not scrub the auth.json a newer turn just wrote.
const sdkHomeOwners = new Map();

// One shared `exit` hook for all in-flight SDK turns: it is attached when the
// first credential is seeded and detached as soon as the last turn finishes, so
// per-turn listeners can neither leak nor trip the EventEmitter max-listeners
// warning under concurrent turns.
const sdkPendingScrubs = new Set();
let sdkExitHookAttached = false;

function sdkExitHook() {
  for (const entry of sdkPendingScrubs) {
    if (sdkHomeOwners.get(entry.codexHome) !== entry.token) continue;
    scrubSdkCredentials(entry.codexHome, entry.apiKey);
  }
  sdkPendingScrubs.clear();
}

function attachSdkExitHook(entry) {
  sdkPendingScrubs.add(entry);
  if (!sdkExitHookAttached) {
    process.on('exit', sdkExitHook);
    sdkExitHookAttached = true;
  }
}

function detachSdkExitHook(entry) {
  sdkPendingScrubs.delete(entry);
  if (sdkExitHookAttached && sdkPendingScrubs.size === 0) {
    process.off('exit', sdkExitHook);
    sdkExitHookAttached = false;
  }
}

function sdkCodexHomeRoot() {
  return path.join(os.tmpdir(), 'super-agent-codex-sdk');
}

function isUnderSdkCodexRoot(target) {
  if (!target) return false;
  const rel = path.relative(path.resolve(sdkCodexHomeRoot()), path.resolve(String(target)));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Remove the plaintext credential material written for one SDK turn.
// `config.toml` holds no API key by itself and resume depends on it, so it is
// kept unless a provider/header config echoed the key verbatim.
function scrubSdkCredentials(codexHome, apiKey) {
  if (!isUnderSdkCodexRoot(codexHome)) return;
  try {
    fs.rmSync(path.join(codexHome, 'auth.json'), { force: true });
  } catch {
    // best effort: a stray temp file must never turn into a turn failure
  }
  const key = String(apiKey ?? '').trim();
  if (!key) return;
  try {
    const configPath = path.join(codexHome, 'config.toml');
    if (fs.readFileSync(configPath, 'utf8').includes(key)) {
      fs.rmSync(configPath, { force: true });
    }
  } catch {
    // no readable config.toml -> nothing to scrub
  }
}

/* ============================================================
   TURN RUNNER (`codex exec --json`)
   ============================================================ */

function runTurn(cmd) {
  const sessionId = cmd && typeof cmd.sessionId === 'string' ? cmd.sessionId : null;
  // Python raised KeyError inside a daemon thread (silently swallowed); mirror
  // the observable behavior: no output, keep serving the protocol.
  if (!sessionId) return;

  const provider = cmd.provider && typeof cmd.provider === 'object' ? cmd.provider : {};
  const mode = provider.mode || 'cli';
  const binary = findCodexBinary(provider.cliPath);

  if (!binary || !fs.existsSync(binary)) {
    emit({
      type: 'error',
      sessionId,
      code: 'CLI_NOT_FOUND',
      message: '未检测到本机 codex CLI。请安装 `@openai/codex` 或在设置中指定 codex 路径。',
    });
    return;
  }

  if (mode === 'sdk' && !String(provider.apiKey ?? '').trim()) {
    emit({
      type: 'error',
      sessionId,
      code: 'CONFIG_REQUIRED',
      message: 'SDK 模式尚未配置 API Key。请在设置中填写 API Key，或切换为「本机 CLI」模式。',
    });
    return;
  }

  const providerSessionId = cmd.providerSessionId;
  const isResume = Boolean(providerSessionId);
  const permissionPlan = resolveTurnPermission(cmd);
  if (permissionPlan.error) {
    emit({
      type: 'error',
      sessionId,
      code: 'CODEX_SANDBOX_UNSUPPORTED',
      message: permissionPlan.error,
    });
    return;
  }

  terminateExistingTask(sessionId);
  turnSeq += 1;
  const turnToken = turnSeq;

  let child = null;
  let finalPrompt = null;
  let capturedThreadId;
  let fullText = '';
  // Last non-empty agent_message of the turn (the final reply), for the
  // turn_completed summary; fullText still accumulates everything streamed.
  let lastMessageText = '';
  const seenTools = new Set();
  const stderrLines = [];
  let lastErrorMsg = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let reasoningTokens = 0;
  let cacheCreationTokens = 0;
  let hasReasoningTokens = false;
  let hasCacheCreationTokens = false;
  let turnHandled = false;
  // SDK-mode credential cleanup state: the isolated CODEX_HOME fed to the child
  // and the plaintext key seeded there, both scrubbed when the turn ends.
  let sdkCodexHome = null;
  let sdkApiKey = '';
  let turnFinalized = false;
  let sdkExitEntry = null;
  const finalizeTurn = () => {
    if (turnFinalized) return;
    turnFinalized = true;
    // Always detach from the process exit hook so repeated turns never accumulate
    // listeners (the shared hook is removed once no turn is pending).
    if (sdkExitEntry) {
      detachSdkExitHook(sdkExitEntry);
      sdkExitEntry = null;
    }
    // Only the owning turn may scrub: a preempting turn for the same session
    // shares the CODEX_HOME and has already re-seeded auth.json for itself.
    if (!sdkCodexHome || sdkHomeOwners.get(sdkCodexHome) !== turnToken) return;
    sdkHomeOwners.delete(sdkCodexHome);
    scrubSdkCredentials(sdkCodexHome, sdkApiKey);
  };

  const emitTurnCompleted = () => {
    // Prefer the last non-empty agent_message (the final reply) so multi-step
    // tool runs don't report the opening preamble as the summary; fall back to
    // the first non-empty line of the accumulated text, then the default text.
    const summary =
      (lastMessageText.trim() ||
        fullText.split(/\r\n|\r|\n/).map((l) => l.trim()).find((l) => l) ||
        '本轮任务已执行完成。').slice(0, 160);
    const decoratedSummary = appendSandboxRuntimeHint(summary);
    const usage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      costUsd: null,
      // OpenAI/Codex `input_tokens` already includes cached input tokens.
      inputIncludesCache: true,
    };
    if (hasReasoningTokens) usage.reasoningTokens = reasoningTokens;
    if (hasCacheCreationTokens) usage.cacheCreationTokens = cacheCreationTokens;
    emit({
      type: 'turn_completed',
      sessionId,
      providerSessionId: capturedThreadId ?? null,
      text: appendSandboxRuntimeHint(fullText.trim() || summary),
      summary: decoratedSummary,
      usage,
      // `codex exec --json` only exposes turn-wide aggregate usage on
      // `turn.completed`; never report it as a single-request context size.
      contextTokensScope: 'turn-total',
    });
  };

  try {
    const env = { ...process.env };
    env.PATH = getFreshWindowsPath();

    const autoCompactTokens = resolveAutoCompactTokens(env, provider);
    const extraConfigFlags = [];
    if (mode === 'sdk') {
      const safeSid = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
      const codexHome = path.join(os.tmpdir(), 'super-agent-codex-sdk', safeSid);
      fs.mkdirSync(codexHome, { recursive: true });
      env.CODEX_HOME = codexHome;
      const apiKey = String(provider.apiKey ?? '').trim();
      const baseUrl = String(provider.baseUrl ?? '').trim().replace(/\/+$/, '');
      env.OPENAI_API_KEY = apiKey;
      // Arm the credential cleanup before the plaintext key hits the disk so a
      // crash/hard exit between writing and finishing the turn still scrubs it.
      sdkCodexHome = codexHome;
      sdkApiKey = apiKey;
      sdkHomeOwners.set(codexHome, turnToken);
      sdkExitEntry = { codexHome, apiKey, token: turnToken };
      attachSdkExitHook(sdkExitEntry);
      if (baseUrl) env.OPENAI_BASE_URL = baseUrl;

      // Newer codex CLI drops the Authorization header unless it can resolve a
      // credential from the isolated CODEX_HOME. Seed auth.json so the API key
      // is recognized immediately in SDK mode instead of failing with 401.
      fs.writeFileSync(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({ OPENAI_API_KEY: apiKey }, null, 2),
        'utf8',
      );

      const customHeaders = parseCustomHeaders(String(provider.customHeaders ?? ''), sessionId);
      const headerKeys = Object.keys(customHeaders);
      const hasProviderConfig = Boolean(baseUrl) || headerKeys.length > 0;
      if (hasProviderConfig || autoCompactTokens !== null) {
        const lines = [];
        // Top-level keys must precede any [table] section in TOML.
        if (hasProviderConfig) lines.push('model_provider = "super_agent"');
        if (autoCompactTokens !== null) {
          lines.push(`model_auto_compact_token_limit = ${autoCompactTokens}`);
        }
        if (hasProviderConfig) {
          const effectiveBaseUrl = baseUrl || 'https://api.openai.com/v1';
          lines.push(
            '',
            '[model_providers.super_agent]',
            'name = "Super Agent"',
            `base_url = ${tomlStr(effectiveBaseUrl)}`,
            'env_key = "OPENAI_API_KEY"',
            'wire_api = "responses"',
          );
          if (headerKeys.length > 0) {
            lines.push('', '[model_providers.super_agent.http_headers]');
            for (const key of headerKeys) {
              lines.push(`${tomlStr(key)} = ${tomlStr(customHeaders[key])}`);
            }
          }
          // Mirror the file config as -c flags so the settings take effect even on
          // CLI versions that ignore parts of config.toml. The legacy
          // `openai_base_url` flag is intentionally dropped: base_url is now the
          // authoritative provider setting.
          extraConfigFlags.push('-c', `model_provider=${tomlStr('super_agent')}`);
          extraConfigFlags.push('-c', `model_providers.super_agent.base_url=${tomlStr(effectiveBaseUrl)}`);
          extraConfigFlags.push('-c', `model_providers.super_agent.env_key=${tomlStr('OPENAI_API_KEY')}`);
          extraConfigFlags.push('-c', `model_providers.super_agent.wire_api=${tomlStr('responses')}`);
          for (const key of headerKeys) {
            extraConfigFlags.push(
              '-c',
              `model_providers.super_agent.http_headers.${tomlStr(key)}=${tomlStr(customHeaders[key])}`,
            );
          }
        }
        fs.writeFileSync(path.join(codexHome, 'config.toml'), `${lines.join('\n')}\n`, 'utf8');
      }
    }
    if (autoCompactTokens !== null) {
      extraConfigFlags.push('-c', `model_auto_compact_token_limit=${autoCompactTokens}`);
    }

    let promptText = String(cmd.prompt ?? '');
    const systemAppend = String(cmd.systemAppend ?? '').trim();
    if (systemAppend && !providerSessionId) {
      promptText = `<system_instructions>\n${systemAppend}\n</system_instructions>\n\n${promptText}`;
    }

    const cwd = String(cmd.cwd ?? '') || process.cwd();
    const isProbeTest = sessionId.startsWith('test_');

    const args = ['exec'];
    if (isResume) args.push('resume');

    args.push('--json', '--skip-git-repo-check');
    if (isProbeTest) args.push('--ephemeral');

    if (!isResume) args.push('-C', cwd);

    let model = String(cmd.model ?? '').trim();
    if (model.endsWith('[1m]')) model = model.slice(0, -4);
    if (model) args.push('--model', model);

    if (isProbeTest) {
      // Keep connectivity checks fast instead of spending 1-2 minutes in high/xhigh reasoning.
      args.push('-c', 'model_reasoning_effort="low"');
    } else {
      // Unified reasoning-effort knob: absent, empty or 'auto' keeps the model
      // default tier; unknown values are silently ignored.
      const effort = REASONING_EFFORT_MAP.get(String(cmd.reasoningEffort ?? '').trim());
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    }

    args.push(...permissionPlan.args);

    args.push(...extraConfigFlags);
    args.push(...buildMcpConfigFlags(cmd.mcpServers));

    const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : [];
    for (const att of attachments) {
      if (att && typeof att === 'object' && typeof att.filePath === 'string' && fs.existsSync(att.filePath)) {
        args.push('-i', att.filePath);
      }
    }

    if (isResume) args.push(String(providerSessionId));

    // Pass "-" so Codex reads the prompt from stdin and receives immediate EOF once closed.
    // This avoids both the `Reading additional input from stdin...` hang (when inheriting
    // the adapter's open stdin pipe) and Windows cmd.exe escaping issues with multiline prompts.
    args.push('-');
    finalPrompt = promptText || '请查看附带的图片并分析。';

    capturedThreadId = providerSessionId ? String(providerSessionId) : null;

    if (permissionPlan.warning) {
      process.stderr.write(`[codex] ${permissionPlan.warning}\n`);
    }
    child = spawnProcess(binary, args, { cwd, env });
  } catch (exc) {
    finalizeTurn();
    if (isCurrentTurn(sessionId, turnToken)) {
      emit({ type: 'error', sessionId, code: 'CODEX_EXCEPTION', message: excMessage(exc) });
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
    finalizeTurn();
    if (turnHandled || !isCurrentTurn(sessionId, turnToken)) return;
    turnHandled = true;
    cleanupRegistration();
    emit({ type: 'error', sessionId, code: 'CODEX_EXCEPTION', message: excMessage(exc) });
  });

  // Feed prompt via stdin and close immediately so Codex never blocks waiting for stdin EOF.
  child.stdin.on('error', () => {
    // EPIPE if codex exits before consuming the prompt — the protocol still
    // reports a proper error via stderr/exit-code handling.
  });
  child.stdin.write(finalPrompt);
  child.stdin.end();

  // Mirror codex stderr, keeping a rolling window for exit-error reporting.
  const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderrRl.on('line', (errLine) => {
    stderrLines.push(`${errLine}\n`);
    if (stderrLines.length > 40) stderrLines.shift();
    process.stderr.write(`[codex] ${errLine}\n`);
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
        return;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;

      const evType = String(ev.type ?? '');

      if (evType === 'thread.started' && typeof ev.thread_id === 'string') {
        capturedThreadId = ev.thread_id;
        return;
      }

      if (
        (evType === 'item.started' || evType === 'item.updated' || evType === 'item.completed') &&
        ev.item &&
        typeof ev.item === 'object' &&
        !Array.isArray(ev.item)
      ) {
        const item = ev.item;
        const itemType = String(item.type ?? '');
        const itemId = String(item.id || `codex_${seenTools.size}`);

        if (itemType === 'agent_message' && evType === 'item.completed') {
          const text = String(item.text || '');
          if (text) {
            lastMessageText = text;
            if (fullText) {
              fullText += `\n\n${text}`;
              emit({ type: 'assistant_delta', sessionId, text: `\n\n${text}` });
            } else {
              fullText = text;
              emit({ type: 'assistant_delta', sessionId, text });
            }
          }
        } else if (itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'file_change') {
          const toolName =
            itemType === 'mcp_tool_call' && item.tool
              ? `mcp · ${item.tool}`
              : itemType === 'command_execution'
                ? 'Bash'
                : itemType;
          const toolInput = String(
            item.command ||
              (item.arguments ? JSON.stringify(item.arguments) : '') ||
              (item.changes ? JSON.stringify(item.changes) : ''),
          ).slice(0, 300);
          if (!seenTools.has(itemId)) {
            seenTools.add(itemId);
            emit({ type: 'tool_call', sessionId, callId: itemId, tool: toolName, input: toolInput });
          }
          if (evType === 'item.completed') {
            const out = formatToolOutput(item.aggregated_output || item.result || item.error);
            const isErr =
              item.status === 'failed' ||
              Boolean(item.error) ||
              (Number.isInteger(item.exit_code) && item.exit_code !== 0);
            emit({
              type: 'tool_result',
              sessionId,
              callId: itemId,
              output: out.slice(0, 2000),
              isError: isErr,
            });
          }
        }
        return;
      }

      if (evType === 'turn.completed') {
        const u = ev.usage;
        if (u && typeof u === 'object' && !Array.isArray(u)) {
          const toInt = (value, fallback) => {
            const n = Number(value);
            return Number.isFinite(n) ? Math.trunc(n) : fallback;
          };
          inputTokens = toInt(u.input_tokens, inputTokens);
          outputTokens = toInt(u.output_tokens, outputTokens);
          cacheReadTokens = toInt(u.cached_input_tokens, cacheReadTokens);
          const outputDetails =
            u.output_tokens_details && typeof u.output_tokens_details === 'object'
              ? u.output_tokens_details
              : {};
          for (const candidate of [
            u.reasoning_output_tokens,
            outputDetails.reasoning_tokens,
            u.reasoning_tokens,
          ]) {
            if (candidate !== undefined && candidate !== null) {
              reasoningTokens = toInt(candidate, 0);
              hasReasoningTokens = true;
              break;
            }
          }
          if (u.cache_creation_input_tokens !== undefined && u.cache_creation_input_tokens !== null) {
            cacheCreationTokens = toInt(u.cache_creation_input_tokens, 0);
            hasCacheCreationTokens = true;
          }
        }
        // Emit turn_completed immediately instead of waiting 7-8s for codex.exe teardown/exit.
        turnHandled = true;
        emitTurnCompleted();
        clearIn(15000, () => killProcessTree(child));
        return;
      }

      if (evType === 'error') {
        const errObj = ev.error;
        const errMsg =
          errObj && typeof errObj === 'object' && !Array.isArray(errObj)
            ? String(errObj.message ?? '')
            : String(ev.message || errObj || line);
        lastErrorMsg = appendSandboxRuntimeHint(errMsg);
        // Codex emits `{"type":"error","message":"Reconnecting... 1/5 (...)"}` while retrying.
        // Do not abort prematurely on transient reconnect notices; wait for turn.failed or exit.
        if (lastErrorMsg.trim().toLowerCase().startsWith('reconnecting')) {
          process.stderr.write(`[codex] ${lastErrorMsg}\n`);
          return;
        }
        turnHandled = true;
        emit({ type: 'error', sessionId, code: 'CODEX_ERROR', message: lastErrorMsg });
        killProcessTree(child);
        clearIn(3000, () => {});
        return;
      }

      if (evType === 'turn.failed') {
        const errObj = ev.error;
        const errMsg =
          errObj && typeof errObj === 'object' && !Array.isArray(errObj)
            ? String(errObj.message ?? '')
            : String(ev.message || errObj || lastErrorMsg || line);
        turnHandled = true;
        emit({
          type: 'error',
          sessionId,
          code: 'CODEX_ERROR',
          message: appendSandboxRuntimeHint(errMsg),
        });
        clearIn(3000, () => killProcessTree(child));
        return;
      }
    } catch (exc) {
      if (isCurrentTurn(sessionId, turnToken)) {
        turnHandled = true;
        emit({ type: 'error', sessionId, code: 'CODEX_EXCEPTION', message: excMessage(exc) });
        killProcessTree(child);
      }
    }
  });

  child.on('close', (code) => {
    stderrRl.close();
    // The child is gone, so the plaintext auth.json for this turn is no longer
    // needed; scrub it regardless of how the turn ended (success, error,
    // cancel/abort) while leaving the session directory itself intact.
    finalizeTurn();
    const stillCurrent = isCurrentTurn(sessionId, turnToken);
    cleanupRegistration();
    if (turnHandled || !stillCurrent) return;
    turnHandled = true;

    const rc = code ?? -1;
    if (rc !== 0) {
      const errMsg = appendSandboxRuntimeHint(
        lastErrorMsg || stderrLines.join('').trim() || `codex 进程退出码 ${rc}`,
      );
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
  // Flush pending stdout writes before exiting.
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
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      emit({ type: 'error', code: 'INVALID_JSON', message: 'Command must be a JSON object.' });
      return;
    }

    const cmdType = cmd.type;
    if (cmdType === 'probe') {
      const provider = cmd.provider && typeof cmd.provider === 'object' ? cmd.provider : {};
      const res = probeCodex(provider);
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
      } catch {
        // Python ran run_turn in a daemon thread whose exceptions were
        // silently dropped; keep the protocol loop alive the same way.
      }
    } else if (cmdType === 'compact_session') {
      emit({
        type: 'error',
        sessionId: cmd.sessionId ?? null,
        reqId: cmd.reqId ?? null,
        code: 'COMPACT_UNSUPPORTED',
        message: 'codex exec 无头模式未提供原生 /compact（仅交互式 TUI 具备），无法安全触发并判定压缩结果。',
      });
    } else if (cmdType === 'cancel') {
      const sid = cmd.sessionId;
      if (typeof sid === 'string') terminateExistingTask(sid);
    } else if (cmdType === 'approval_response') {
      // no-op
    } else if (cmdType === 'shutdown') {
      // adapter.py relied on stdin EOF for teardown; the explicit event makes
      // it deterministic (kill all running turns, flush, exit).
      shutdown();
    }
  });

  rl.on('close', () => {
    // stdin EOF means the runner is shutting the harness down: kill any still
    // running turns so the process can exit instead of lingering.
    terminateAllTasks();
    const safety = setTimeout(() => process.exit(0), 3000);
    safety.unref();
  });
}

// Run the protocol loop only when executed directly (`node adapter.mjs`);
// importing the module (tests) must not consume the caller's stdin.
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    // Compare normalized file paths, not URL strings: on Windows the argv[1]
    // drive letter / path casing can differ from import.meta.url, and a raw
    // string comparison could mis-detect the entry (and wrongly start the
    // stdin readline loop when this module is imported by the tests).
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
  DEFAULT_AUTO_COMPACT_TOKENS,
  DEFAULT_CODEX_MODELS,
  buildMcpConfigFlags,
  expandEnvVars,
  findCodexBinary,
  formatToolOutput,
  getFreshWindowsPath,
  parseCmdShim,
  prepareSpawn,
  probeCodex,
  quoteWinArg,
  detectCodexNativeSandboxSupport,
  resolveTurnPermission,
  resolveAutoCompactTokens,
  whichSync,
};
