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
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  compactMessages,
  estimateTokens,
  resolveAutoCompactTokens,
  resolveProviderAutoCompactTokens,
  trimHistoryForPersistence,
} from './compaction.mjs';

const DEFAULT_DEEPSEEK_MODELS = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', source: 'detected' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', source: 'detected' },
];

// Cloudflare (Error 1010) blocks interpreter-default User-Agents, so every
// outbound request must send a clean, browser/SDK-like UA unless the caller
// explicitly overrides it via custom headers.
const DEFAULT_USER_AGENT = 'OpenAI/JS 4.86.0';

// A coding turn frequently needs many inspect → edit → verify rounds. The old
// hard-coded 12-step ceiling made models run out of budget while still
// reading, then silently report a fake success. Keep a generous default and
// let operators tune it per deployment/tests.
const DEFAULT_MAX_STEPS = 40;
const MAX_STEPS_UPPER_BOUND = 200;
const MAX_STEPS_ENV_KEYS = [
  'SUPER_AGENT_DEEPSEEK_MAX_STEPS',
  'DEEPSEEK_MAX_STEPS',
  'DEEPSEEK_MAX_TURNS',
];

// Streaming requests must not be killed by a fixed wall-clock budget: a long
// thinking turn or a large file edit can legitimately stream for many minutes
// as long as bytes keep arriving. Instead, every request carries a sliding
// idle timer that aborts only after the response stays silent for this long.
// Override via env (tests / tuning), e.g. SUPER_AGENT_DEEPSEEK_IDLE_TIMEOUT_MS=120.
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const STREAM_IDLE_TIMEOUT_ENV_KEY = 'SUPER_AGENT_DEEPSEEK_IDLE_TIMEOUT_MS';

/** Resolve the sliding idle timeout (ms) from env, falling back to the default. */
function resolveStreamIdleTimeoutMs(env = process.env) {
  const raw = env[STREAM_IDLE_TIMEOUT_ENV_KEY];
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Math.trunc(Number(raw));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

function resolveMaxSteps(cmd, provider) {
  const candidates = [
    cmd && cmd.maxSteps,
    provider && provider.maxSteps,
    ...MAX_STEPS_ENV_KEYS.map((key) => process.env[key]),
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const parsed = Math.trunc(Number(raw));
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed, MAX_STEPS_UPPER_BOUND);
    }
  }
  return DEFAULT_MAX_STEPS;
}

/* ============================================================
   SHELL RESOLUTION (Windows Git Bash / PowerShell UTF-8)
   ============================================================ */

// Environment variables checked (in order) before the well-known install
// locations. Mirrors the discovery convention used by claude-code's
// cli-resolver so one shared Git Bash install can serve every harness.
const GIT_BASH_ENV_KEYS = ['SUPER_AGENT_GIT_BASH', 'CLAUDE_CODE_GIT_BASH_PATH'];

// PowerShell prologue that forces the console AND the output stream to real
// UTF-8 (no BOM), eliminating GBK mojibake from native Windows tools.
const POWERSHELL_UTF8_PROLOGUE =
  '[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; ';

function osDisplayName(platform) {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  return 'Linux';
}

/** Pure, dependency-injected selector for the shell used by `run_command`.
 *
 * - Linux/macOS: `/bin/sh -c`.
 * - Windows: prefer Git Bash (env override then well-known paths) with
 *   `bash -c` (never `-lc`, so login profiles cannot rewrite `cwd`), injecting
 *   `LANG`/`LC_ALL=C.UTF-8`.
 * - Windows without Git Bash: UTF-8 PowerShell, never bare `cmd.exe`.
 */
function resolveShellSpec({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') {
    return {
      kind: 'posix',
      platform,
      label: 'Linux/macOS (sh)',
      command: '/bin/sh',
      argsPrefix: ['-c'],
      env: {},
    };
  }

  const candidates = [];
  for (const key of GIT_BASH_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== null && String(value).trim()) {
      candidates.push(String(value).trim());
    }
  }
  candidates.push('C:\\Program Files\\Git\\bin\\bash.exe');
  candidates.push('C:\\Program Files\\Git\\usr\\bin\\bash.exe');
  candidates.push('C:\\Program Files (x86)\\Git\\bin\\bash.exe');
  const localAppData = env.LOCALAPPDATA ? String(env.LOCALAPPDATA).trim() : '';
  if (localAppData) {
    candidates.push(path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'));
  }

  for (const candidate of candidates) {
    let found = false;
    try {
      found = Boolean(exists(candidate));
    } catch {
      found = false;
    }
    if (found) {
      return {
        kind: 'git-bash',
        platform,
        label: 'Windows (Git Bash)',
        command: candidate,
        argsPrefix: ['-c'],
        env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      };
    }
  }

  return {
    kind: 'powershell',
    platform,
    label: 'Windows (PowerShell, UTF-8)',
    command: 'powershell.exe',
    argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
    env: {},
  };
}

/** Build the concrete spawn command + args for one shell invocation. */
function buildShellInvocation(shellSpec, command) {
  if (shellSpec.kind === 'powershell') {
    return {
      command: shellSpec.command,
      args: [...shellSpec.argsPrefix, `${POWERSHELL_UTF8_PROLOGUE}${command}`],
    };
  }
  return { command: shellSpec.command, args: [...shellSpec.argsPrefix, command] };
}

/** Human-readable guidance describing the real OS + selected shell, injected
 * into the system prompt and the `run_command` tool description. */
function buildShellGuidance(shellSpec) {
  const osName = osDisplayName(shellSpec.platform);
  const lines = [
    `当前运行环境：${osName}；run_command 使用的 Shell：${shellSpec.label}（${shellSpec.command}）。`,
  ];
  if (shellSpec.kind === 'powershell') {
    lines.push(
      'PowerShell 语法提示：多条命令请用 `;` 分隔（不要使用 `&&`）；避免使用 `2>/dev/null`，如需丢弃错误输出请用 `2>$null`；重定向、管道按 PowerShell 语法书写。',
    );
    lines.push('控制台已强制 UTF-8 编码，命令输出将以 UTF-8 解码，不会出现 GBK 乱码。');
  } else if (shellSpec.kind === 'git-bash') {
    lines.push(
      'Git Bash 语法提示：可使用 POSIX 命令（如 ls、grep、sed、cat）以及 `2>/dev/null`、`&&` 等写法。',
    );
    lines.push('环境已设置 LANG/LC_ALL=C.UTF-8，命令输出以 UTF-8 解码。');
  } else {
    lines.push('POSIX sh 语法提示：可使用 POSIX 命令与 `&&`、`2>/dev/null` 等写法，命令输出以 UTF-8 解码。');
  }
  return lines.join('\n');
}

/** Append the read-only scratch-dir hint to the shell guidance so the model
 * knows where it may write throwaway scripts / rendered artifacts. */
function buildScratchGuidance(shellGuidance, perm, scratchDir) {
  const base = String(shellGuidance ?? '');
  if (perm !== 'read-only' || !scratchDir) return base;
  return [
    base,
    `只读模式暂存区：本次会话可用 $${SCRATCH_DIR_ENV_KEY} = ${scratchDir} ` +
      '（位于用户工作区之外，用户仓库本身仍然严格只读）。' +
      `如需写临时脚本或落盘渲染图，请先用 \`write_file\` 写入 $${SCRATCH_DIR_ENV_KEY} ` +
      '（例如 "$SUPER_AGENT_SCRATCH_DIR/calc.mjs"），' +
      '再用 `node "$SUPER_AGENT_SCRATCH_DIR/calc.mjs"` 运行，或给 bundled-skills 脚本加 ' +
      '`--out "$SUPER_AGENT_SCRATCH_DIR/out.svg"`。禁止写入用户工作区、禁止 `..` 逃逸。',
  ]
    .filter(Boolean)
    .join('\n');
}

/* ============================================================
   REASONING EFFORT
   ============================================================ */

// Sessions whose upstream endpoint rejected `reasoning_effort` (DeepSeek
// official API / dialects that 400 on unknown params). Once marked, the field
// is never sent again for that session.
const reasoningEffortUnsupportedSessions = new Set();

/** Map the unified `reasoningEffort` value to the OpenAI-compatible
 * `reasoning_effort` wire value. Returns undefined when the field must be
 * omitted entirely (undefined/null/empty/auto/unknown). */
function mapDeepSeekReasoningEffort(effort) {
  const value = effort === undefined || effort === null ? '' : String(effort).trim().toLowerCase();
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  if (value === 'max') return 'high';
  return undefined;
}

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

// read_file window: a coding turn routinely needs to inspect files of a few
// hundred lines. A tiny default window forced dozens of chunked reads per
// file; 400 lines by default (up to 1000 on explicit request) with a generous
// character cap reads most files in one shot.
const READ_FILE_DEFAULT_LINES = 400;
const READ_FILE_MAX_LINES = 1000;
const READ_FILE_CHAR_LIMIT = 40_000;
const READ_FILE_MAX_BYTES = 2 * 1024 * 1024;
const READ_FILE_BINARY_SNIFF_BYTES = 4096;

/* ============================================================
   READ-ONLY GUARD (permissionLevel === 'read-only')
   ============================================================ */

const READ_ONLY_REFUSAL_PREFIX = '只读权限（read-only）已拒绝：';

/* ============================================================
   ISOLATED SCRATCH DIR (read-only sessions)
   ============================================================ */

// Read-only sessions keep the user workspace 100% read-only, but still need a
// place to drop throwaway scripts / rendered artifacts. Every session gets an
// isolated directory OUTSIDE the workspace, exported as $SUPER_AGENT_SCRATCH_DIR.
const SCRATCH_DIR_ENV_KEY = 'SUPER_AGENT_SCRATCH_DIR';

function pathModuleForPlatform(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** True when `target` is `root` itself or lives strictly inside it. */
function isSameOrInsidePath(target, root, platform = process.platform) {
  const pm = pathModuleForPlatform(platform);
  const norm = (value) => {
    const abs = pm.resolve(String(value ?? ''));
    return platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const t = norm(target);
  const r = norm(root).replace(/[\\/]+$/, '');
  if (!r) return false;
  return t === r || t.startsWith(r + pm.sep);
}

/** `realpath` of `target`, or of its deepest existing ancestor with the
 * remaining tail re-appended — so symlinked parents still resolve (this is what
 * defeats a symlink inside the scratch dir that points back into the repo). */
function realpathWithExistingAncestor(target, platform = process.platform) {
  const pm = pathModuleForPlatform(platform);
  const resolved = pm.resolve(String(target ?? ''));
  const tail = [];
  let cursor = resolved;
  for (let hop = 0; hop < 64; hop += 1) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? pm.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = pm.dirname(cursor);
      if (!parent || parent === cursor) break;
      tail.push(pm.basename(cursor));
      cursor = parent;
    }
  }
  return resolved;
}

/** Sanitized per-session directory name (no separators, no `..`). */
function safeScratchSessionId(sessionId) {
  const safe = String(sessionId ?? '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return safe || 'session';
}

/** True when `candidate` (and its real path) sit outside the user workspace. */
function isOutsideWorkspace(candidate, cwd, platform = process.platform) {
  const pm = pathModuleForPlatform(platform);
  const cwdAbs = pm.resolve(String(cwd ?? '') || process.cwd());
  const cwdReal = realpathWithExistingAncestor(cwdAbs, platform);
  const candidateAbs = pm.resolve(String(candidate ?? ''));
  const candidateReal = realpathWithExistingAncestor(candidateAbs, platform);
  for (const probe of [candidateAbs, candidateReal]) {
    if (isSameOrInsidePath(probe, cwdAbs, platform)) return false;
    if (isSameOrInsidePath(probe, cwdReal, platform)) return false;
  }
  return true;
}

/** Resolve (and create) the isolated scratch dir for one session.
 *
 * Honours an externally provided `env.SUPER_AGENT_SCRATCH_DIR` only when it
 * really lives outside the user workspace; anything else (inside `cwd`, equal
 * to `cwd`, empty, unusable) falls back to
 * `<os.tmpdir()>/super-agent-scratch/<session>`.
 */
function resolveScratchDir(sessionId, cwd, env = process.env) {
  const platform = process.platform;
  const cwdAbs = path.resolve(String(cwd ?? '') || process.cwd());
  const envObj = env && typeof env === 'object' ? env : {};
  const rawExternal = String(envObj[SCRATCH_DIR_ENV_KEY] ?? '').trim();
  const fallback = path.join(os.tmpdir(), 'super-agent-scratch', safeScratchSessionId(sessionId));

  if (rawExternal) {
    const candidate = path.resolve(rawExternal);
    if (isOutsideWorkspace(candidate, cwdAbs, platform)) {
      try {
        fs.mkdirSync(candidate, { recursive: true });
        return candidate;
      } catch {
        // Unusable external location: fall through to the tmpdir default.
      }
    }
  }
  try {
    fs.mkdirSync(fallback, { recursive: true });
  } catch {
    // Nothing else to do: the caller still gets a stable path to report.
  }
  return fallback;
}

/** Expand `$SUPER_AGENT_SCRATCH_DIR` / `${…}` / `$env:…` / `%…%` spellings. */
function expandScratchDirSpellings(rawPath, scratchDir) {
  const text = String(rawPath ?? '');
  return text
    .replace(/\$\{SUPER_AGENT_SCRATCH_DIR\}/gi, scratchDir)
    .replace(/\$env:SUPER_AGENT_SCRATCH_DIR\b/gi, scratchDir)
    .replace(/\$SUPER_AGENT_SCRATCH_DIR\b/gi, scratchDir)
    .replace(/%SUPER_AGENT_SCRATCH_DIR%/gi, scratchDir);
}

/** Validate a read-only `write_file` target: it must land strictly inside the
 * session scratch dir — never in the workspace, never via `..`, never through a
 * symlink that resolves elsewhere. */
function resolveScratchWriteTarget(rawPath, scratchDir, cwd) {
  const platform = process.platform;
  const scratchAbs = path.resolve(String(scratchDir ?? ''));
  const cwdAbs = path.resolve(String(cwd ?? '') || process.cwd());
  if (!String(scratchDir ?? '').trim()) {
    return { ok: false, reason: '缺少会话暂存目录（$SUPER_AGENT_SCRATCH_DIR）。' };
  }
  if (isSameOrInsidePath(scratchAbs, cwdAbs, platform) || !isOutsideWorkspace(scratchAbs, cwdAbs, platform)) {
    return { ok: false, reason: '会话暂存目录不可用（位于用户工作区内）。' };
  }
  const scratchReal = realpathWithExistingAncestor(scratchAbs, platform);

  const expanded = expandScratchDirSpellings(rawPath, scratchAbs).trim();
  if (!expanded) return { ok: false, reason: '缺少写入路径。' };
  const target = path.resolve(cwdAbs, expanded);
  const targetReal = realpathWithExistingAncestor(target, platform);

  if (
    isSameOrInsidePath(target, cwdAbs, platform) ||
    isSameOrInsidePath(targetReal, cwdAbs, platform) ||
    isSameOrInsidePath(target, realpathWithExistingAncestor(cwdAbs, platform), platform)
  ) {
    return { ok: false, reason: `只读模式严禁写入用户工作区：${rawPath}` };
  }
  if (!isSameOrInsidePath(target, scratchAbs, platform) || !isSameOrInsidePath(targetReal, scratchReal, platform)) {
    return {
      ok: false,
      reason: `只读模式仅允许写入会话暂存目录（$SUPER_AGENT_SCRATCH_DIR）：${rawPath}`,
    };
  }
  return { ok: true, path: target };
}

/** Tools that run arbitrary code / mutate state and are never allowed read-only. */
const READ_ONLY_BLOCKED_TOOL_NAMES = ['browser_run_code_unsafe', 'edit_file'];

/**
 * True when a tool name is one of the read-only-forbidden tools, either bare
 * (`browser_run_code_unsafe`) or with a server prefix
 * (`browser:browser_run_code_unsafe`, `mcp__browser__browser_run_code_unsafe`).
 */
function isReadOnlyBlockedToolName(rawName) {
  const name = String(rawName ?? '').trim().toLowerCase();
  if (!name) return false;
  return READ_ONLY_BLOCKED_TOOL_NAMES.some(
    (blocked) => name === blocked || new RegExp(`(^|[^a-z0-9])${blocked}$`).test(name),
  );
}

/** Commands that mutate the filesystem / system state and are blocked read-only. */
const READ_ONLY_WRITE_COMMANDS = new Set([
  'rm', 'rmdir', 'del', 'erase', 'mv', 'move', 'cp', 'copy', 'chmod', 'chown', 'chgrp',
  'touch', 'mkdir', 'md', 'tee', 'truncate', 'dd', 'ln', 'install', 'shred', 'mkfs', 'format',
  'xcopy', 'robocopy', 'mklink', 'attrib', 'xargs',
  'remove-item', 'ri', 'new-item', 'ni', 'set-content', 'add-content', 'out-file',
  'clear-content', 'set-item', 'copy-item', 'move-item', 'rename-item', 'remove-itemproperty',
  'sudo', 'doas',
  'pip', 'pip3', 'conda', 'brew', 'apt', 'apt-get', 'yum', 'dnf', 'choco', 'winget', 'scoop',
  'wget', 'unzip', 'zip', '7z', 'tar', 'gzip', 'gunzip',
  'npx', 'bunx',
]);

/** Shells / interpreters that execute inline code: never allowed read-only. */
const READ_ONLY_BLOCKED_INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'cmd', 'powershell', 'pwsh',
  'eval', 'exec', 'source', 'iex', 'invoke-expression', 'start-process', 'call',
  'wscript', 'cscript', 'perl', 'ruby', 'php', 'node_repl', 'osascript',
]);

const READ_ONLY_GIT_WRITE_SUBCOMMANDS = new Set([
  'commit', 'push', 'add', 'reset', 'clean', 'checkout', 'switch', 'restore', 'rm', 'mv',
  'apply', 'am', 'merge', 'rebase', 'cherry-pick', 'stash', 'init', 'clone', 'tag', 'pull',
  'fetch', 'submodule', 'gc', 'config',
]);

const READ_ONLY_PKG_WRITE_SUBCOMMANDS = new Set([
  'install', 'i', 'add', 'ci', 'uninstall', 'remove', 'rm', 'un', 'update', 'up', 'upgrade',
  'publish', 'link', 'unlink', 'prune', 'dedupe', 'init', 'create', 'dlx', 'exec', 'rebuild',
  'patch', 'deploy', 'pack', 'version', 'run', 'run-script', 'test', 'start',
]);

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'corepack']);

/** awk dialects able to shell out from inside their own program text. */
const READ_ONLY_AWK_COMMANDS = new Set(['awk', 'gawk', 'nawk', 'mawk']);

/* ---- quote-aware lexing + variable expansion for the read-only guard ---- */

// Characters a backslash may escape OUTSIDE quotes. Anything else keeps the
// backslash verbatim so Windows paths (`C:\Users\me\run.mjs`) survive lexing.
const SHELL_ESCAPABLE_CHARS = new Set([
  '"', "'", '\\', '$', '`', ' ', '\t', ';', '|', '&', '>', '<', '(', ')', '#', '~', '*', '?',
]);
// Inside double quotes POSIX only escapes these; `\` before anything else is
// a literal backslash (required for `"C:\Users\...\file.mjs"`).
const SHELL_DOUBLE_QUOTE_ESCAPABLE_CHARS = new Set(['"', '\\', '$', '`']);

// The only environment variable the guard expands. Everything else stays
// unresolved and is rejected — an unexpanded variable is never trusted.
const READ_ONLY_EXPANDABLE_ENV_KEYS = new Set([
  'SUPER_AGENT_BUNDLED_SKILLS_DIR',
  'SUPER_AGENT_SCRATCH_DIR',
]);

/** Lower-cased command name of the first token (`/usr/bin/Node.EXE` → `node`). */
function commandBasename(token) {
  const raw = String(token ?? '').trim();
  const base = raw.split(/[\\/]/).pop() || raw;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/i, '');
}

/**
 * Quote-aware lexer for one command line.
 *
 * Splits the line on unquoted `;` / `|` / `&` / newline and each segment into
 * tokens, while:
 *   - keeping the real text inside `'…'` / `"…"` (a quoted script path like
 *     `node "C:/x/inspect-dwg.mjs"` keeps its path instead of collapsing to
 *     `""`), stripping only the surrounding quotes,
 *   - preserving spaces inside quotes (`"… /skill with space/run.mjs"`),
 *   - blocking write redirections that appear OUTSIDE quotes (`grep "a>b"` is
 *     still allowed) while tolerating stream control (`2>/dev/null`, `2>$null`,
 *     `2>&1`, `1>&2`, `>&-`).
 *
 * Returns `{ ok: true, segments }` (segments = array of token arrays) or
 * `{ ok: false, reason }`.
 */
function lexShellCommand(rawCommand) {
  const text = String(rawCommand ?? '');
  const segments = [];
  let tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;

  const flushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (quote === "'") {
      hasToken = true;
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (quote === '"') {
      hasToken = true;
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '\\') {
        const next = text[i + 1];
        if (next !== undefined && SHELL_DOUBLE_QUOTE_ESCAPABLE_CHARS.has(next)) {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    // --- outside quotes ---
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next !== undefined && SHELL_ESCAPABLE_CHARS.has(next)) {
        current += next;
        i += 1;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      flushSegment();
      continue;
    }
    if (ch === '>') {
      const tail = text.slice(i);
      // `2>/dev/null` and `2>$null` discard a stream instead of writing disk.
      const discard = /^>\s*(?:\/dev\/null|\$null)/i.exec(tail);
      if (discard && current === '2') {
        current = '';
        hasToken = false;
        i += discard[0].length - 1;
        continue;
      }
      // `2>&1` / `1>&2` / `>&-` only duplicate or close a stream.
      const dupe = /^>&\s*(?:\d+|-)/.exec(tail);
      if (dupe) {
        i += dupe[0].length - 1;
        continue;
      }
      return { allowed: false, reason: '只读模式禁止写入重定向（> / >>）。' };
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return { allowed: false, reason: '只读模式拒绝未闭合的引号命令。' };
  }
  flushSegment();
  return { ok: true, segments };
}

/** Resolve a `$VAR` name against same-line locals and the env whitelist. */
function lookupReadOnlyVar(name, ctx) {
  const raw = String(name ?? '');
  if (!raw) return null;
  if (ctx.locals.has(raw)) return ctx.locals.get(raw);
  const lower = raw.toLowerCase();
  for (const [key, value] of ctx.locals) {
    if (key.toLowerCase() === lower) return value;
  }
  if (READ_ONLY_EXPANDABLE_ENV_KEYS.has(raw.toUpperCase())) {
    const env = ctx.env && typeof ctx.env === 'object' ? ctx.env : {};
    const value = env[raw] ?? env[raw.toUpperCase()];
    if (value === undefined || value === null) return null;
    return String(value);
  }
  return null;
}

/**
 * Expand variables inside one token for path-whitelist validation.
 *
 * Supported: `$VAR`, `${VAR}`, `$env:VAR`, `%VAR%` (PowerShell / cmd spellings),
 * plus locals assigned earlier on the same command line. Command substitution
 * (`$(...)`, backticks) and any still-unresolved reference are rejected.
 */
function expandShellToken(rawToken, ctx) {
  const token = String(rawToken ?? '');
  if (token.includes('$(') || token.includes('`')) {
    return { allowed: false, reason: '只读模式禁止命令替换（$(...) / `...`）：' + token };
  }

  let out = '';
  let i = 0;
  while (i < token.length) {
    const ch = token[i];

    if (ch === '$' && token[i + 1] === '{') {
      const close = token.indexOf('}', i + 2);
      if (close === -1) {
        return { allowed: false, reason: '只读模式拒绝解析未闭合的变量引用：' + token };
      }
      const name = token.slice(i + 2, close).replace(/^env:/i, '');
      const value = lookupReadOnlyVar(name, ctx);
      if (value === null) {
        return { allowed: false, reason: `只读模式拒绝展开未定义/非白名单变量：\${${name}}` };
      }
      out += value;
      i = close + 1;
      continue;
    }

    if (ch === '$') {
      const m = /^\$(?:env:)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(token.slice(i));
      if (m) {
        const value = lookupReadOnlyVar(m[1], ctx);
        if (value === null) {
          return { allowed: false, reason: `只读模式拒绝展开未定义/非白名单变量：$${m[1]}` };
        }
        out += value;
        i += m[0].length;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '%') {
      const m = /^%([A-Za-z_][A-Za-z0-9_]*)%/.exec(token.slice(i));
      if (m) {
        const value = lookupReadOnlyVar(m[1], ctx);
        if (value === null) {
          return { allowed: false, reason: `只读模式拒绝展开未定义/非白名单变量：%${m[1]}%` };
        }
        out += value;
        i += m[0].length;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  if (/\$(?:env:)?\{?[A-Za-z_]/i.test(out) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(out)) {
    return { allowed: false, reason: '只读模式拒绝未展开的变量引用：' + token };
  }
  return { ok: true, value: out };
}

/**
 * Consume leading `NAME=value` / `$Name = value` assignments of a segment,
 * recording their (expanded) literal values as same-line locals and returning
 * the index of the real command token.
 */
function consumeLeadingAssignments(tokens, ctx) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];

    const posix = /^\$?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token);
    if (posix) {
      const expanded = expandShellToken(posix[2], ctx);
      if (!expanded.ok) return expanded;
      ctx.locals.set(posix[1], expanded.value);
      index += 1;
      continue;
    }

    const psName = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(token);
    if (psName && tokens[index + 1] === '=' && tokens[index + 2] !== undefined) {
      const expanded = expandShellToken(tokens[index + 2], ctx);
      if (!expanded.ok) return expanded;
      ctx.locals.set(psName[1], expanded.value);
      index += 3;
      continue;
    }

    break;
  }
  return { ok: true, index };
}

/** Windows Git Bash exposes `C:\foo` as `/c/foo`; fold that back to a drive path. */
function normalizeForPlatform(input, platform) {
  let text = String(input ?? '');
  if (platform === 'win32') {
    const gitBash = /^\/([A-Za-z])(?=\/|$)/.exec(text);
    if (gitBash) {
      text = `${gitBash[1].toUpperCase()}:${text.slice(gitBash[0].length) || '/'}`;
    }
  }
  return text;
}

/** Platform-aware absolute path resolution (also collapses `..` → traversal safe). */
function resolvePathForPlatform(input, platform, base) {
  const value = normalizeForPlatform(input, platform);
  if (platform === 'win32') {
    const baseDir = base ? normalizeForPlatform(base, platform) : process.cwd();
    return path.win32.resolve(baseDir, value);
  }
  const baseDir = base ? String(base) : process.cwd();
  return path.posix.resolve(baseDir, value);
}

/** True when `target` lives inside one of `roots` (case-insensitive on win32). */
function isInsideAnyRoot(target, roots, platform = process.platform) {
  const win = platform === 'win32';
  const sep = win ? '\\' : '/';
  const norm = (p) => {
    const s = String(p ?? '');
    return win ? s.toLowerCase() : s;
  };
  const t = norm(target);
  return roots.some((root) => {
    const r = norm(root).replace(/[\\/]+$/, '');
    return t === r || t.startsWith(r + sep);
  });
}

/**
 * Read-only scripts may still emit artifacts (`--out <path>`), but only into an
 * allowed root (the session scratch dir) — never into the user workspace or any
 * system path.
 */
function checkReadOnlyScriptOutTargets(args, context) {
  const { cwd, allowedScriptRoots, platform } = context;
  const outFlags = ['--out', '-o', '--output', '--outfile', '--write'];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? '');
    const lower = arg.toLowerCase();
    let rawTarget = null;
    if (outFlags.includes(lower)) {
      rawTarget = args[i + 1] === undefined ? '' : String(args[i + 1]);
    } else {
      const eq = outFlags.find((flag) => lower.startsWith(`${flag}=`));
      if (eq) rawTarget = arg.slice(eq.length + 1);
    }
    if (rawTarget === null) continue;
    const target = resolvePathForPlatform(rawTarget, platform, cwd);
    if (isInsideAnyRoot(target, [cwd], platform)) {
      return { allowed: false, reason: `只读模式禁止脚本把产物写入用户工作区：${rawTarget}` };
    }
    if (!isInsideAnyRoot(target, allowedScriptRoots, platform)) {
      return {
        allowed: false,
        reason:
          `只读模式仅允许把脚本产物写入会话暂存目录（\$SUPER_AGENT_SCRATCH_DIR）：${rawTarget}`,
      };
    }
  }
  return { allowed: true };
}

/** Validate one already-lexed + expanded command token list. */
function checkReadOnlyTokens(tokens, context) {
  if (tokens.length === 0) return { allowed: true };
  const { cwd, allowedScriptRoots, platform } = context;

  const cmd = commandBasename(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((arg) => arg.toLowerCase());

  if (READ_ONLY_WRITE_COMMANDS.has(cmd)) {
    return { allowed: false, reason: `只读模式禁止执行写入/破坏性命令：${cmd}` };
  }
  if (READ_ONLY_BLOCKED_INTERPRETERS.has(cmd)) {
    return { allowed: false, reason: `只读模式禁止执行解释器/内联代码：${cmd}` };
  }

  // awk can shell out through system()/popen() inside its program text: the
  // only inline-code escape left once interpreters are blocked. Scoped to the
  // awk family so a quoted search pattern (`rg -n "system\("`) stays allowed.
  if (
    READ_ONLY_AWK_COMMANDS.has(cmd) &&
    args.some((arg) => /\b(?:system|popen|exec|shell_exec)\s*\(/.test(arg))
  ) {
    return { allowed: false, reason: '只读模式禁止内联代码/进程调用（system()/exec()）。' };
  }

  // Bare `env` / `printenv` only lists the environment (read-only), but
  // `env VAR=1 <cmd>` must still validate the wrapped command in full.
  if (cmd === 'env') {
    let index = 0;
    while (index < args.length) {
      const arg = args[index];
      if (arg === '-S' || arg === '--split-string' || arg.startsWith('--split-string=')) {
        return { allowed: false, reason: '只读模式禁止 env -S（会把字符串再次解析成命令）。' };
      }
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
        index += 2;
        continue;
      }
      if (arg.startsWith('-')) {
        index += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        index += 1;
        continue;
      }
      break;
    }
    const wrapped = args.slice(index);
    if (wrapped.length === 0) return { allowed: true };
    const verdict = checkReadOnlyTokens(wrapped, context);
    if (!verdict.allowed) return verdict;
    return { allowed: true };
  }

  if (PACKAGE_MANAGERS.has(cmd)) {
    const sub = lowerArgs.find((arg) => !arg.startsWith('-')) || '';
    if (sub && READ_ONLY_PKG_WRITE_SUBCOMMANDS.has(sub)) {
      return { allowed: false, reason: `只读模式禁止 ${cmd} ${sub}（会写入依赖或产物）。` };
    }
    return { allowed: true };
  }

  if (cmd === 'git') {
    const writeSub = lowerArgs.find((arg) => READ_ONLY_GIT_WRITE_SUBCOMMANDS.has(arg));
    if (writeSub) {
      return { allowed: false, reason: `只读模式禁止 git ${writeSub}（会改动仓库状态）。` };
    }
    return { allowed: true };
  }

  if (cmd === 'sed' && args.some((arg) => /^-i/.test(arg) || arg === '--in-place')) {
    return { allowed: false, reason: '只读模式禁止 sed -i 原地改写文件。' };
  }

  if (cmd === 'find') {
    const bad = args.find(
      (arg) =>
        arg === '-delete' ||
        arg === '-exec' ||
        arg === '-execdir' ||
        arg === '-ok' ||
        arg === '-okdir' ||
        /^-(fprint|fls)/.test(arg),
    );
    if (bad) return { allowed: false, reason: `只读模式禁止 find ${bad}（会写入或执行命令）。` };
    return { allowed: true };
  }

  if (cmd === 'curl') {
    const bad = args.find(
      (arg) =>
        arg === '-o' ||
        arg === '-O' ||
        arg === '--output' ||
        arg === '-T' ||
        arg === '--upload-file' ||
        arg === '-d' ||
        arg === '--data' ||
        arg === '--data-raw' ||
        arg === '--data-binary' ||
        arg.startsWith('--output=') ||
        arg.startsWith('--upload-file='),
    );
    if (bad) return { allowed: false, reason: `只读模式禁止 curl ${bad}（会下载/上传文件）。` };
    return { allowed: true };
  }

  // node / deno / bun / python: only bundled-skills read-only scripts, never -e / -c.
  if (cmd === 'node' || cmd === 'nodejs' || cmd === 'deno' || cmd === 'bun') {
    if (lowerArgs[0] === 'eval' || lowerArgs[0] === 'repl') {
      return { allowed: false, reason: `只读模式禁止 ${cmd} ${lowerArgs[0]}（内联代码执行）。` };
    }
    const evalFlag = args.find(
      (arg) =>
        arg === '--eval' ||
        arg === '--print' ||
        arg.startsWith('--eval=') ||
        arg.startsWith('--print=') ||
        /^-[a-z]*[ep]$/i.test(arg),
    );
    if (evalFlag) {
      return { allowed: false, reason: `只读模式禁止 ${cmd} ${evalFlag}（内联代码执行）。` };
    }
    const scriptArg = args.find((arg) => !arg.startsWith('-'));
    if (!scriptArg) {
      if (args.some((arg) => arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h')) {
        return { allowed: true };
      }
      return { allowed: false, reason: `只读模式禁止无脚本的 ${cmd} 交互/标准输入执行。` };
    }
    const outVerdict = checkReadOnlyScriptOutTargets(args, { cwd, allowedScriptRoots, platform });
    if (!outVerdict.allowed) return outVerdict;
    const scriptPath = resolvePathForPlatform(scriptArg, platform, cwd);
    if (!isInsideAnyRoot(scriptPath, allowedScriptRoots, platform)) {
      return {
        allowed: false,
        reason:
          `只读模式仅允许执行 bundled-skills 或会话暂存目录（\$SUPER_AGENT_SCRATCH_DIR）下的脚本；` +
          `${scriptArg} 不在允许目录内（可用目录：${allowedScriptRoots.join(' , ') || '未配置'}）。`,
      };
    }
    return { allowed: true };
  }

  if (cmd === 'python' || cmd === 'python3' || cmd === 'py') {
    const inlineFlag = args.find(
      (arg) => /^-[a-z]*c$/i.test(arg) || /^-[cm]/i.test(arg) || arg === '-',
    );
    if (inlineFlag) {
      return { allowed: false, reason: `只读模式禁止 ${cmd} ${inlineFlag}（内联代码执行）。` };
    }
    const scriptArg = args.find((arg) => !arg.startsWith('-'));
    if (!scriptArg) {
      return { allowed: false, reason: `只读模式禁止无脚本的 ${cmd} 交互执行。` };
    }
    const outVerdict = checkReadOnlyScriptOutTargets(args, { cwd, allowedScriptRoots, platform });
    if (!outVerdict.allowed) return outVerdict;
    const scriptPath = resolvePathForPlatform(scriptArg, platform, cwd);
    if (!isInsideAnyRoot(scriptPath, allowedScriptRoots, platform)) {
      return {
        allowed: false,
        reason: `只读模式仅允许执行 bundled-skills 或会话暂存目录（\$SUPER_AGENT_SCRATCH_DIR）下的脚本：${scriptArg}`,
      };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

/**
 * Decide whether a shell command stays inside the read-only contract.
 *
 * Allowed: inspection commands (ls / cat / rg / grep / git log / git diff / … ),
 * bare `env` / `printenv`, and `node <bundled-skills-dir>/…` read-only skill
 * scripts (including quoted paths and `$SUPER_AGENT_BUNDLED_SKILLS_DIR`
 * spellings).
 * Blocked: write redirections (`>` `>>`) outside quotes, mutating commands
 * (rm/del/mv/cp/chmod/touch/…, `git commit|push|add|…`, `npm|pnpm install`),
 * inline code execution (`node -e`, `python -c`, `powershell -c`, nested
 * shells), command substitution (`$(…)` / backticks), and any script path that
 * escapes the allowed roots (including via `..` after variable expansion).
 * Returns `{ allowed: true }` or `{ allowed: false, reason }`.
 */
function checkReadOnlyCommand(command, options = {}) {
  const text = String(command ?? '').trim();
  if (!text) return { allowed: false, reason: '命令为空。' };

  const platform = options.platform ? String(options.platform) : process.platform;
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const cwd = resolvePathForPlatform(options.cwd ? String(options.cwd) : process.cwd(), platform);
  const allowedScriptRoots = (options.allowedScriptRoots ?? [])
    .map((root) => String(root ?? '').trim())
    .filter(Boolean)
    .map((root) => resolvePathForPlatform(root, platform));
  // The session scratch dir is an allowed script root (read-only sessions may
  // run throwaway scripts they wrote there), but ONLY while it truly lives
  // outside the user workspace.
  const scratchCandidates = [
    options.scratchDir,
    options.env && typeof options.env === 'object' ? options.env[SCRATCH_DIR_ENV_KEY] : '',
    process.env[SCRATCH_DIR_ENV_KEY],
  ];
  for (const rawScratch of scratchCandidates) {
    const text = String(rawScratch ?? '').trim();
    if (!text) continue;
    // A scratch root that sits inside the user workspace is never trusted.
    const resolvedScratch = resolvePathForPlatform(text, platform, cwd);
    if (isInsideAnyRoot(resolvedScratch, [cwd], platform)) continue;
    if (platform === process.platform && !isOutsideWorkspace(resolvedScratch, cwd, platform)) continue;
    if (!allowedScriptRoots.includes(resolvedScratch)) allowedScriptRoots.push(resolvedScratch);
  }

  const lexed = lexShellCommand(text);
  if (!lexed.ok) return { allowed: false, reason: lexed.reason || '命令无法解析。' };

  const ctx = { env, locals: new Map() };

  for (const rawTokens of lexed.segments) {
    const consumed = consumeLeadingAssignments(rawTokens, ctx);
    if (!consumed.ok) return { allowed: false, reason: consumed.reason };
    const segmentTokens = rawTokens.slice(consumed.index);
    if (segmentTokens.length === 0) continue;

    const resolvedTokens = [];
    for (const rawToken of segmentTokens) {
      const expanded = expandShellToken(rawToken, ctx);
      if (!expanded.ok) return { allowed: false, reason: expanded.reason };
      resolvedTokens.push(expanded.value);
    }

    const verdict = checkReadOnlyTokens(resolvedTokens, { cwd, allowedScriptRoots, platform });
    if (!verdict.allowed) return verdict;
  }

  return { allowed: true };
}


/** Script roots (bundled-skills dirs) usable read-only on THIS node. */
function resolveReadOnlyScriptRoots(skillsEnv) {
  const candidates = [
    process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR,
    skillsEnv && typeof skillsEnv === 'object' ? skillsEnv.SUPER_AGENT_BUNDLED_SKILLS_DIR : '',
  ];
  const roots = [];
  for (const raw of candidates) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const resolved = path.resolve(text);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

/* ---- grep_search: pure-Node recursive text search (read-only) ---- */

const GREP_SEARCH_DEFAULT_RESULTS = 50;
const GREP_SEARCH_MAX_RESULTS = 100;
const GREP_SEARCH_MAX_FILE_BYTES = 1024 * 1024;
const GREP_SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

/** Tiny glob matcher supporting `*`, `**`, `?` and `{a,b}`. */
function globToRegExp(glob) {
  const raw = String(glob ?? '').trim();
  if (!raw) return null;
  const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        out += '.*';
        i += 2;
        if (raw[i] === '/') i += 1;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const close = raw.indexOf('}', i + 1);
      if (close > i + 1) {
        const options = raw.slice(i + 1, close).split(',').map(escapeRe);
        out += `(?:${options.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    out += escapeRe(ch);
    i += 1;
  }
  return new RegExp(`^${out}$`);
}

async function runGrepSearchTool(args, cwd) {
  const pattern = args.pattern === undefined || args.pattern === null ? '' : String(args.pattern);
  if (!pattern) return ['grep_search 需要非空的 pattern。', true];
  const ignoreCase = args.ignoreCase === true;
  let matcher;
  if (args.isRegex === true) {
    try {
      matcher = new RegExp(pattern, ignoreCase ? 'i' : '');
    } catch (err) {
      return [`grep_search 正则表达式非法：${String(err && err.message ? err.message : err)}`, true];
    }
  } else {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    matcher = { test: (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle) };
  }
  const globRe = globToRegExp(args.glob);
  const globHasSlash = String(args.glob ?? '').includes('/');
  const rootPath = path.resolve(cwd, String(args.path ?? '.'));
  const requestedMax = Math.trunc(Number(args.maxResults));
  const maxResults = Math.min(
    Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : GREP_SEARCH_DEFAULT_RESULTS,
    GREP_SEARCH_MAX_RESULTS,
  );
  const results = [];
  let limitHit = false;

  const scanFile = async (filePath) => {
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > GREP_SEARCH_MAX_FILE_BYTES) return;
    if (globRe) {
      const rel = path.relative(rootPath, filePath).split(path.sep).join('/');
      const base = path.basename(filePath);
      const token = globHasSlash ? rel || base : base;
      if (!globRe.test(token)) return;
    }
    let buf;
    try {
      buf = await fs.promises.readFile(filePath);
    } catch {
      return;
    }
    if (buf.subarray(0, Math.min(READ_FILE_BINARY_SNIFF_BYTES, buf.length)).includes(0)) return;
    const lines = buf.toString('utf8').split(/\r?\n/);
    const relCwd = path.relative(cwd, filePath).split(path.sep).join('/') || path.basename(filePath);
    for (let i = 0; i < lines.length; i += 1) {
      if (!matcher.test(lines[i])) continue;
      if (results.length >= maxResults) {
        limitHit = true;
        return;
      }
      results.push(`${relCwd}:${i + 1}: ${lines[i]}`);
    }
  };

  const walk = async (dir, depth) => {
    if (limitHit || depth > 32) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (limitHit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (GREP_SEARCH_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.sa-bundle-tmp')) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        await scanFile(full);
      }
    }
  };

  let rootStat;
  try {
    rootStat = await fs.promises.stat(rootPath);
  } catch {
    return [`grep_search 路径不存在：${rootPath}`, true];
  }
  if (rootStat.isFile()) await scanFile(rootPath);
  else if (rootStat.isDirectory()) await walk(rootPath, 0);
  else return [`grep_search 只能搜索文件或目录：${rootPath}`, true];

  if (results.length === 0) return ['grep_search 未找到匹配。', false];
  const suffix = limitHit ? `\n[grep_search 提示：结果已达上限 ${maxResults} 条，可能存在更多匹配。]` : '';
  return [`${results.join('\n')}${suffix}`, false];
}

/* ---- soft reminder: N consecutive read-only tool steps without a write ---- */

const READ_ONLY_STREAK_NUDGE_EVERY = 12;
const READ_ONLY_STREAK_NUDGE =
  '提示：已连续多轮只做读取/搜索，尚未写入任何改动。如果任务需要修改，请现在按计划调用 write_file / edit_file；如果只是调研，请尽快给出结论。';
const READ_ONLY_WORKSPACE_TOOL_NAMES = new Set([
  'read_file',
  'list_dir',
  'grep_search',
  'read_skill',
  'list_skills',
]);

/** True when a tool call is strictly read-only (never mutates workspace state). */
function isReadOnlyWorkspaceToolCall(name, args, cwd, readOnlyScriptRoots = []) {
  const tName = String(name ?? '').trim().toLowerCase();
  if (READ_ONLY_WORKSPACE_TOOL_NAMES.has(tName)) return true;
  if (tName === 'run_command') {
    const command = String(args && args.command !== undefined ? args.command : '');
    const verdict = checkReadOnlyCommand(command, {
      cwd,
      allowedScriptRoots: Array.isArray(readOnlyScriptRoots) ? readOnlyScriptRoots : [],
    });
    return verdict.allowed === true;
  }
  return false;
}

/**
 * Advance the "consecutive read-only tool steps" counter.
 *
 * `readOnlyFlags` holds one boolean per tool call executed in this step
 * (true = strictly read-only). Any non-read-only call, an empty step, or a
 * read-only permission session resets the streak to 0. Returns
 * `{ streak, nudge }`; `nudge` is a soft reminder string at every `every`-th
 * consecutive read-only step. The caller only appends it to `messages` — it
 * never triggers an extra request and never aborts the loop.
 */
function updateReadOnlyStreak(streak, readOnlyFlags, options = {}) {
  const permissionLevel = String(options.permissionLevel ?? '');
  const rawEvery = Math.trunc(Number(options.every));
  const every = Number.isFinite(rawEvery) && rawEvery > 0 ? rawEvery : READ_ONLY_STREAK_NUDGE_EVERY;
  if (permissionLevel === 'read-only') return { streak: 0, nudge: null };
  const flags = Array.isArray(readOnlyFlags) ? readOnlyFlags : [];
  if (flags.length === 0 || flags.some((flag) => flag !== true)) return { streak: 0, nudge: null };
  const rawStreak = Math.trunc(Number(streak));
  const next = (Number.isFinite(rawStreak) && rawStreak > 0 ? rawStreak : 0) + 1;
  return { streak: next, nudge: next % every === 0 ? READ_ONLY_STREAK_NUDGE : null };
}

function workspaceTools(perm, shellGuidance = '', scratchDir = '') {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Read a text file in the workspace. Returns up to 400 lines by default starting at line 1; ' +
          'pass startLine (1-based, alias offset) and/or endLine (1-based, inclusive) or limit (up to 1000) to page. ' +
          'Output is capped at about 40,000 characters; if truncated, the hint reports the returned range and the next offset. ' +
          'Files larger than 2MB or containing binary/NUL bytes are rejected: use the file-inspector skill or run_command slicing instead.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Relative or absolute path.' },
            startLine: {
              type: 'integer',
              description: '1-based starting line number (default 1). Alias: offset.',
            },
            offset: {
              type: 'integer',
              description: 'Alias of startLine (1-based starting line number).',
            },
            endLine: {
              type: 'integer',
              description: '1-based inclusive end line (optional; narrowed further by limit).',
            },
            limit: {
              type: 'integer',
              description: `Max lines to return (default ${READ_FILE_DEFAULT_LINES}, max ${READ_FILE_MAX_LINES}).`,
            },
          },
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
  const readOnly = perm === 'read-only';
  // Under read-only the user workspace stays strictly untouchable, but the
  // session scratch dir is writable so throwaway scripts / rendered artifacts
  // have somewhere to land.
  const writeDescription = readOnly
    ? 'Write or overwrite a file INSIDE the session scratch dir only ' +
      `(${SCRATCH_DIR_ENV_KEY}${scratchDir ? ` = ${scratchDir}` : ''}). ` +
      'Writing anywhere in the user workspace is forbidden in read-only mode: ' +
      `pass a path like "$\{${SCRATCH_DIR_ENV_KEY}}/calc.mjs".`
    : 'Write or overwrite a file in the workspace.';
  tools.push({
    type: 'function',
    function: {
      name: 'write_file',
      description: writeDescription,
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
      },
    },
  });
  if (!readOnly) {
    // edit_file: precise in-place string replacement guarded by a unique-match rule.
    tools.push({
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Replace an exact string inside an existing workspace file. `old_string` must match exactly once ' +
          '(include more surrounding context, or pass `replace_all: true` to replace every occurrence). ' +
          'Fails with a clear error on 0 matches or ambiguous (>1) matches without touching the file.',
        parameters: {
          type: 'object',
          required: ['path', 'old_string', 'new_string'],
          properties: {
            path: { type: 'string', description: 'Relative or absolute path.' },
            old_string: { type: 'string', description: 'Exact text to replace (alias: target).' },
            new_string: { type: 'string', description: 'Replacement text (alias: replacement).' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
          },
        },
      },
    });
  }
  // grep_search: pure-Node recursive text search (allowed read-only, no shell needed).
  tools.push({
    type: 'function',
    function: {
      name: 'grep_search',
      description:
        'Search file contents recursively inside the workspace with plain substring or regex matching. ' +
        'Skips node_modules/.git/dist/.sa-bundle-tmp-*, binary files and files over 1MB. ' +
        'Returns `relPath:lineNo: lineContent` lines (default maxResults 50, capped at 100).',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string', description: 'Text or regular expression to search for.' },
          isRegex: { type: 'boolean', description: 'Treat pattern as a JavaScript RegExp (default false).' },
          ignoreCase: { type: 'boolean', description: 'Case-insensitive match (default false).' },
          path: { type: 'string', description: 'Directory (or file) to search under (default .).' },
          glob: { type: 'string', description: 'File glob filter, e.g. "*.ts" or "*.{ts,tsx}".' },
          maxResults: { type: 'integer', description: 'Max matches to return (default 50, max 100).' },
        },
      },
    },
  });
  // `run_command` stays available read-only, but restricted to inspection
  // commands and bundled-skills read-only scripts (enforced at execution time).
  const readOnlyHint = readOnly
    ? '\n只读模式（read-only）：仅允许只读检索命令、`node <bundled-skills-dir>/...` 只读技能脚本' +
      '与会话暂存目录（$SUPER_AGENT_SCRATCH_DIR）内的脚本；' +
      '禁止写入重定向（> / >>）、写/破坏命令（rm/del/mv/cp/chmod/git commit/git push/npm install/pnpm install）' +
      '与内联代码执行（node -e / python -c / powershell -c）。' +
      (scratchDir
        ? `\n本次会话的暂存目录为 ${scratchDir}（可用 \`write_file\` 写入该目录后再运行，例如 \`node "$SUPER_AGENT_SCRATCH_DIR/calc.mjs"\`）。`
        : '')
    : '';
  tools.push({
    type: 'function',
    function: {
      name: 'run_command',
      description: ['Run a shell command inside the workspace.', shellGuidance, readOnlyHint]
        .filter(Boolean)
        .join('\n'),
      parameters: {
        type: 'object',
        required: ['command'],
        properties: { command: { type: 'string' } },
      },
    },
  });
  return tools;
}

function normalizePositiveMs(value, fallback) {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function killProcessTree(child, { platform = process.platform } = {}) {
  const pid = child && child.pid;
  const killDirect = () => {
    try {
      if (child && typeof child.kill === 'function') child.kill('SIGKILL');
    } catch {
      // ignore
    }
  };
  if (!pid) {
    killDirect();
    return;
  }
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', killDirect);
    } catch {
      killDirect();
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    killDirect();
  }
}

function runShellCommand(command, cwd, options = {}) {
  const timeoutMs = normalizePositiveMs(options.timeoutMs, 60_000);
  const killGraceMs = normalizePositiveMs(options.killGraceMs, 2000);
  const killTree =
    typeof options.killTree === 'function' ? options.killTree : (target) => killProcessTree(target);
  const timeoutLabel =
    timeoutMs % 1000 === 0
      ? `${timeoutMs / 1000} second${timeoutMs === 1000 ? '' : 's'}`
      : `${timeoutMs}ms`;

  return new Promise((resolve) => {
    const shellSpec = resolveShellSpec();
    const invocation = buildShellInvocation(shellSpec, command);
    const extraEnv = options.env && typeof options.env === 'object' ? options.env : {};
    const childEnv = { ...process.env, ...shellSpec.env, ...extraEnv };
    const scratchDir = String(options.scratchDir ?? extraEnv[SCRATCH_DIR_ENV_KEY] ?? '').trim();
    if (scratchDir) {
      try {
        fs.mkdirSync(scratchDir, { recursive: true });
      } catch {
        // Best effort: the path is still exported so the child can report it.
      }
      childEnv[SCRATCH_DIR_ENV_KEY] = scratchDir;
    }
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: childEnv,
      });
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
    let timeoutTimer = null;
    let killFallbackTimer = null;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
        killFallbackTimer = null;
      }
      child.removeListener('error', onError);
      child.removeListener('close', onClose);
      try {
        child.stdout?.removeAllListeners('data');
        child.stderr?.removeAllListeners('data');
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
      } catch {
        // ignore
      }
    };

    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += decOut.end();
      stderr += decErr.end();
      if (timedOut) {
        const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
        const out = `${combined ? `${combined}\n` : ''}Command timed out after ${timeoutLabel}`.slice(0, 4000);
        resolve([out, true]);
        return;
      }
      const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
      const out = combined.slice(0, 4000) || `Exit code ${code}`;
      resolve([out, code !== 0]);
    };

    function onError() {
      finish(-1);
    }

    function onClose(code) {
      finish(code);
    }

    child.stdout.on('data', (chunk) => {
      stdout += decOut.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += decErr.write(chunk);
    });
    child.on('error', onError);
    child.on('close', onClose);

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (settled) return;
      timedOut = true;
      try {
        killTree(child);
      } catch {
        // ignore
      }
      // Hard fallback: on Windows (or if a grandchild escapes the process
      // group) the stdio handles may stay open and `close` may never fire.
      // Settle with the captured output instead of hanging forever.
      killFallbackTimer = setTimeout(() => {
        killFallbackTimer = null;
        finish(null);
      }, killGraceMs);
    }, timeoutMs);
  });
}

async function execWorkspaceTool(name, args, cwd, options = {}) {
  const perm = String(options && options.permissionLevel ? options.permissionLevel : 'workspace-auto');
  const readOnly = perm === 'read-only';
  const optEnv = options.env && typeof options.env === 'object' ? options.env : {};
  const scratchDir = String(options.scratchDir ?? optEnv[SCRATCH_DIR_ENV_KEY] ?? '').trim();
  try {
    if (readOnly && name === 'write_file') {
      // Read-only keeps the workspace 100% untouchable but still allows
      // throwaway files inside the isolated session scratch dir.
      const target = resolveScratchWriteTarget(args.path, scratchDir, cwd);
      if (!target.ok) return [`${READ_ONLY_REFUSAL_PREFIX}${target.reason}`, true];
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.writeFileSync(target.path, String(args.content ?? ''), 'utf8');
      return [`Wrote ${target.path}`, false];
    }
    if (readOnly && name === 'run_command') {
      // Same env the child process will run with, so `$SUPER_AGENT_BUNDLED_SKILLS_DIR`
      // / `$SUPER_AGENT_SCRATCH_DIR` (and other whitelisted expansions) resolve
      // exactly as they will at run time.
      const childEnv = { ...process.env, ...optEnv };
      if (scratchDir) childEnv[SCRATCH_DIR_ENV_KEY] = scratchDir;
      const verdict = checkReadOnlyCommand(String(args.command ?? ''), {
        cwd,
        allowedScriptRoots: Array.isArray(options.allowedScriptRoots) ? options.allowedScriptRoots : [],
        scratchDir,
        env: childEnv,
      });
      if (!verdict.allowed) {
        return [`${READ_ONLY_REFUSAL_PREFIX}${verdict.reason}`, true];
      }
      return await runShellCommand(String(args.command ?? ''), cwd, {
        env: scratchDir ? { [SCRATCH_DIR_ENV_KEY]: scratchDir } : {},
        scratchDir,
      });
    }
    if (name === 'read_file') {
      const p = path.resolve(cwd, String(args.path ?? ''));
      const stat = await fs.promises.stat(p);
      if (!stat.isFile()) {
        return [`read_file 只能读取普通文件：${p}。目录请改用 list_dir。`, true];
      }
      if (stat.size > READ_FILE_MAX_BYTES) {
        return [
          `read_file 拒绝读取超大文件：${p}（${stat.size} 字节，超过 2MB 上限）。` +
            '请改用 file-inspector 技能脚本或 run_command（head/tail/sed/Select-Object 等）切片读取。',
          true,
        ];
      }
      const sniffLen = Math.min(READ_FILE_BINARY_SNIFF_BYTES, stat.size);
      if (sniffLen > 0) {
        const handle = await fs.promises.open(p, 'r');
        try {
          const sniffBuf = Buffer.alloc(sniffLen);
          const { bytesRead } = await handle.read(sniffBuf, 0, sniffLen, 0);
          if (sniffBuf.subarray(0, bytesRead).includes(0)) {
            return [
              `read_file 拒绝读取二进制文件：${p}（前 ${READ_FILE_BINARY_SNIFF_BYTES} 字节包含 NUL 0x00 字节）。` +
                '请改用 file-inspector 技能脚本或 run_command 切片读取。',
              true,
            ];
          }
        } finally {
          await handle.close();
        }
      }
      const data = await fs.promises.readFile(p, 'utf8');
      const allLines = data.split(/\r?\n/);
      const totalLines = allLines.length;
      const pickNumber = (value) => {
        if (value === undefined || value === null || value === '') return null;
        const parsed = Math.trunc(Number(value));
        return Number.isFinite(parsed) ? parsed : null;
      };
      const rawStart = pickNumber(args.startLine) ?? pickNumber(args.offset);
      const rawEnd = pickNumber(args.endLine);
      const rawLimit = pickNumber(args.limit);
      const startLine = rawStart !== null && rawStart >= 1 ? rawStart : 1;
      if (startLine > totalLines) {
        return [`[read_file 提示：offset=${startLine} 超出文件范围，文件共 ${totalLines} 行。]`, false];
      }
      let windowLines = rawLimit !== null && rawLimit > 0 ? rawLimit : READ_FILE_DEFAULT_LINES;
      if (rawEnd !== null && rawEnd >= startLine) {
        windowLines = Math.min(windowLines, rawEnd - startLine + 1);
      }
      windowLines = Math.min(Math.max(1, windowLines), READ_FILE_MAX_LINES);
      const startIndex = startLine - 1;
      const endExclusive = Math.min(startIndex + windowLines, totalLines);
      const returned = [];
      let usedChars = 0;
      let endLine = startIndex;
      let lineClipped = false;
      for (let i = startIndex; i < endExclusive; i++) {
        const line = allLines[i];
        const extra = (returned.length > 0 ? 1 : 0) + line.length;
        if (usedChars + extra > READ_FILE_CHAR_LIMIT) {
          if (returned.length === 0) {
            returned.push(line.slice(0, READ_FILE_CHAR_LIMIT));
            endLine = i + 1;
            lineClipped = true;
          }
          break;
        }
        returned.push(line);
        usedChars += extra;
        endLine = i + 1;
      }
      const out = returned.join('\n');
      const truncated = endLine < totalLines || lineClipped;
      // A complete, untruncated read stays verbatim (no header/hint) so small
      // files come back byte-for-byte as requested.
      if (!truncated) return [out, false];
      const nextOffset = endLine + 1;
      const rangeText = endLine >= startLine ? `第 ${startLine}-${endLine} 行` : `第 ${startLine} 行`;
      return [
        `${out}\n[read_file 提示：Showing lines ${startLine}-${endLine} of ${totalLines}；` +
          `文件共 ${totalLines} 行，本次返回${rangeText}` +
          `${lineClipped ? '（该行超出单次字符上限，行尾未包含）' : ''}，内容可能被截断。` +
          `下一次请使用 offset=${nextOffset}（startLine=${nextOffset}）继续读取（limit 最大 ${READ_FILE_MAX_LINES} 行）。]`,
        false,
      ];
    }
    if (name === 'list_dir') {
      const p = path.resolve(cwd, String(args.path ?? '.'));
      const entries = (await fs.promises.readdir(p)).sort().slice(0, 200);
      return [entries.join('\n'), false];
    }
    if (name === 'edit_file') {
      if (readOnly) {
        return [`${READ_ONLY_REFUSAL_PREFIX}只读模式禁止 edit_file（会修改文件内容）。`, true];
      }
      const p = path.resolve(cwd, String(args.path ?? ''));
      const oldText = args.old_string !== undefined ? args.old_string : args.target;
      const newText = args.new_string !== undefined ? args.new_string : args.replacement;
      if (typeof oldText !== 'string' || oldText.length === 0) {
        return ['edit_file 需要非空的 old_string（别名 target）作为待替换文本。', true];
      }
      if (typeof newText !== 'string') {
        return ['edit_file 需要 new_string（别名 replacement）作为替换文本。', true];
      }
      const stat = await fs.promises.stat(p);
      if (!stat.isFile()) return [`edit_file 只能编辑普通文件：${p}。`, true];
      const current = await fs.promises.readFile(p, 'utf8');
      const occurrences = current.split(oldText).length - 1;
      if (occurrences === 0) {
        return [
          `edit_file 未找到匹配内容：${p} 中不存在 old_string；请先用 read_file 核对精确文本（含缩进与换行）。`,
          true,
        ];
      }
      const replaceAll = args.replace_all === true;
      if (occurrences > 1 && !replaceAll) {
        return [
          `edit_file 匹配到 ${occurrences} 处 old_string（${p}），为避免歧义已拒绝；` +
            '请补充更多上下文使其唯一匹配，或显式传 replace_all=true。',
          true,
        ];
      }
      const next = replaceAll
        ? current.split(oldText).join(newText)
        : current.replace(oldText, () => newText);
      await fs.promises.writeFile(p, next, 'utf8');
      return [`Edited ${p}（替换 ${replaceAll ? occurrences : 1} 处）`, false];
    }
    if (name === 'grep_search') {
      return await runGrepSearchTool(args, cwd);
    }
    if (name === 'write_file') {
      const p = path.resolve(cwd, String(args.path ?? ''));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(args.content ?? ''), 'utf8');
      return [`Wrote ${p}`, false];
    }
    if (name === 'run_command') {
      return await runShellCommand(String(args.command ?? ''), cwd, {
        env: scratchDir ? { [SCRATCH_DIR_ENV_KEY]: scratchDir } : {},
        scratchDir,
      });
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
   PLATFORM SKILL MCP BRIDGE (control-plane hosted skills)
   ============================================================ */

// When the session has active platform skills, the control plane passes a
// `skills` MCP descriptor whose `env` names the internal skill endpoints
// (`SUPER_AGENT_API_URL` / `SUPER_AGENT_PROJECT_ID` /
// `SUPER_AGENT_SKILL_ROLE`). Like the Super Agent bridge we never spawn a
// generic stdio MCP subprocess: both tools are plain HTTP calls so the same
// code path serves Commander (`super_agent`) and Operator (workspace tools)
// sessions.
const SKILL_TOOL_NAMES = new Set(['read_skill', 'list_skills']);
const SKILL_CONTROL_PLANE_TIMEOUT_MS = 15_000;

/** OpenAI function-tool definitions for the platform-managed skills. */
function skillMcpTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'list_skills',
        description:
          'List the platform-managed skills provisioned for this session. Returns skill names ' +
          'with a short summary each; call read_skill to load a skill body before using it.',
        parameters: { type: 'object', properties: {} },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_skill',
        description:
          'Read a platform-managed skill: returns the skill instructions (SKILL.md by default) so you ' +
          'can follow them. Read the relevant skill before performing the task it covers.',
        parameters: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Skill name exactly as returned by list_skills.' },
            file: {
              type: 'string',
              description:
                'Optional file inside the skill bundle, relative to the skill root ' +
                "(e.g. 'reference/api.md'). Omit to read the skill's main instructions.",
            },
          },
        },
      },
    },
  ];
}

/** Route one platform-skill tool call to the control plane HTTP API.
 * Always resolves to `[text, isError]`; failures degrade to readable text so a
 * missing/unreachable control plane never crashes the session. */
async function callSkillControlPlane(toolName, args, skillsEnv) {
  if (!SKILL_TOOL_NAMES.has(toolName)) return [`Unknown skill tool: ${toolName}`, true];
  const env = skillsEnv && typeof skillsEnv === 'object' ? skillsEnv : {};
  const apiUrl = String(env.SUPER_AGENT_API_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const projectId = String(env.SUPER_AGENT_PROJECT_ID || '');
  const role = String(env.SUPER_AGENT_SKILL_ROLE || 'operator');
  try {
    if (toolName === 'list_skills') {
      const url =
        `${apiUrl}/api/internal/skills/index` +
        `?projectId=${encodeURIComponent(projectId)}&role=${encodeURIComponent(role)}`;
      const resp = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': DEFAULT_USER_AGENT },
        signal: AbortSignal.timeout(SKILL_CONTROL_PLANE_TIMEOUT_MS),
      });
      const text = await resp.text();
      if (!resp.ok) {
        return [`list_skills 调用失败（HTTP ${resp.status}）：${text.slice(0, 2000)}`, true];
      }
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        return [text, false];
      }
      if (parsed && Array.isArray(parsed.skills)) return [JSON.stringify(parsed.skills), false];
      return [JSON.stringify(parsed), false];
    }

    // Control-plane contract: { projectId, role, name, file }. `file` stays an
    // empty string when the model omits it so the server falls back to the
    // skill's main instructions (SKILL.md).
    const payload = {
      projectId,
      role,
      name: String(args && args.name != null ? args.name : ''),
      file: args && args.file != null ? String(args.file) : '',
    };
    const resp = await fetch(`${apiUrl}/api/internal/skills/read`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SKILL_CONTROL_PLANE_TIMEOUT_MS),
    });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      const detail = parsed && typeof parsed.error === 'string' ? parsed.error : text;
      return [`read_skill 调用失败（HTTP ${resp.status}）：${String(detail).slice(0, 2000)}`, true];
    }
    if (parsed && Array.isArray(parsed.content)) {
      const out = parsed.content
        .map((part) =>
          part && typeof part === 'object'
            ? part.type === 'text' || part.text !== undefined
              ? String(part.text ?? '')
              : JSON.stringify(part)
            : String(part),
        )
        .filter((chunk) => chunk !== '')
        .join('\n');
      if (parsed.isError) {
        return [out || 'read_skill 未能读取该技能，请确认技能名称是否正确。', true];
      }
      return [out, false];
    }
    if (parsed && typeof parsed.error === 'string') return [`read_skill 失败：${parsed.error}`, true];
    return [text, Boolean(parsed && parsed.isError)];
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

function persistSessionHistory(histPath, messages) {
  const dir = path.dirname(histPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(histPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(trimHistoryForPersistence(messages, 40)), 'utf8');
    fs.renameSync(tmpPath, histPath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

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

  const baseUrl = resolveChatCompletionsBase(provider.baseUrl);
  const endpoint = resolveChatCompletionsEndpoint(provider.baseUrl);
  let model = String(cmd.model ?? 'deepseek-chat').trim();
  if (model.endsWith('[1m]')) {
    model = model.slice(0, -4);
  }
  const cwd = String(cmd.cwd ?? '') || process.cwd();
  const perm = String(cmd.permissionLevel ?? 'workspace-auto');
  const systemAppend = String(cmd.systemAppend ?? '').trim();
  const reasoningEffort = mapDeepSeekReasoningEffort(cmd.reasoningEffort);
  // Resolve the real OS + shell once per turn and surface it to the model in
  // both the system prompt and the run_command tool description.
  const shellSpec = resolveShellSpec();
  const shellGuidance = buildShellGuidance(shellSpec);
  // Isolated scratch dir: created per session, never inside the user workspace.
  const scratchDir = resolveScratchDir(sessionId, cwd);
  const scratchShellGuidance = buildScratchGuidance(shellGuidance, perm, scratchDir);
  const effectiveSystemAppend = [systemAppend, scratchShellGuidance].filter(Boolean).join('\n\n');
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
  // Platform skills are independent from the Super Agent bridge: they are
  // injected in BOTH Commander (`super_agent` MCP) and Operator (workspace
  // tools) sessions, and never when the session has no active skill.
  const hasSkillsMcp = Boolean(mcpServers && mcpServers.skills && mcpServers.skills.env);
  const skillsEnv =
    hasSkillsMcp && mcpServers.skills.env && typeof mcpServers.skills.env === 'object' ? mcpServers.skills.env : {};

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

  if (effectiveSystemAppend) {
    if (messages.length > 0 && messages[0].role === 'system') {
      messages[0].content = effectiveSystemAppend;
    } else {
      messages.unshift({ role: 'system', content: effectiveSystemAppend });
    }
  }
  const appendMessage = (message) => {
    messages.push(message);
    persistSessionHistory(histPath, messages);
  };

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

  appendMessage({ role: 'user', content: userContent });

  const browserServer =
    mcpServers.browser && typeof mcpServers.browser === 'object' ? mcpServers.browser : null;
  const browserEnv =
    browserServer && browserServer.env && typeof browserServer.env === 'object' ? browserServer.env : null;
  const hasBrowserMcp = browserEnv !== null;

  const readOnlyScriptRoots = perm === 'read-only' ? resolveReadOnlyScriptRoots(skillsEnv) : [];
  const tools = hasSuperAgentMcp
    ? superAgentMcpTools()
    : workspaceTools(perm, scratchShellGuidance, scratchDir);
  if (hasSkillsMcp) tools.push(...skillMcpTools());
  const browserToolNames = new Set();
  const blockedBrowserToolNames = new Set();
  if (hasBrowserMcp) {
    try {
      const browserTools = await fetchBrowserTools(browserEnv);
      for (const tool of browserTools) {
        const toolName = String(tool && tool.name ? tool.name : '').trim();
        if (!toolName) continue;
        // Read-only sessions must never be offered inline-code browser tools
        // (browser_run_code_unsafe, bare or server-prefixed). Remember them so a
        // hallucinated call is refused explicitly instead of looking "unknown".
        if (perm === 'read-only' && isReadOnlyBlockedToolName(toolName)) {
          blockedBrowserToolNames.add(toolName);
          continue;
        }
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

  const maxSteps = resolveMaxSteps(cmd, provider);
  const autoCompactTokens = resolveAutoCompactTokens(process.env, provider);
  let lastPromptTokens = 0;
  // Real prompt/context occupancy of the most recent model request. OpenAI
  // `prompt_tokens` already includes cached tokens, so it is the true total
  // context size for that single request (do not add cacheRead again).
  let lastRequestContextTokens = 0;
  let lastPromptBaseCount = 0;
  let lastRequestMessageCount = 0;
  let compacting = false;
  let totalIn = 0;
  let totalOut = 0;
  let totalCacheRead = 0;
  let totalReasoning = 0;
  let totalCacheCreation = 0;
  let hasCacheCreationTokens = false;
  let finalAssistantText = '';
  let lastAssistantText = '';
  let lastReasoningText = '';
  let stepLimitHit = false;
  let readOnlyStreak = 0;
  let emptyResponseNotice = '';
  let emptyRetries = 0;
  let lengthContinuations = 0;
  let continuationText = '';

  const addUsage = (usage) => {
    if (!usage || typeof usage !== 'object') return;
    const promptTokens = Math.trunc(Number(usage.prompt_tokens) || 0);
    totalIn += promptTokens;
    if (promptTokens > 0) {
      lastPromptTokens = promptTokens;
      lastRequestContextTokens = promptTokens;
      lastPromptBaseCount = lastRequestMessageCount;
    }
    totalOut += Math.trunc(Number(usage.completion_tokens) || 0);
    const details =
      usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
        ? usage.prompt_tokens_details
        : {};
    const cachedFromDetails = Number(details.cached_tokens);
    const cachedFromDeepSeek = Number(usage.prompt_cache_hit_tokens);
    // OpenAI reports `prompt_tokens_details.cached_tokens`, DeepSeek reports
    // `prompt_cache_hit_tokens`. They describe the same bucket, so take the
    // larger value per response instead of double-counting when a compatible
    // gateway returns both.
    const cached = Math.max(
      Number.isFinite(cachedFromDetails) ? Math.trunc(cachedFromDetails) : 0,
      Number.isFinite(cachedFromDeepSeek) ? Math.trunc(cachedFromDeepSeek) : 0,
      0,
    );
    totalCacheRead += cached;
    const completionDetails =
      usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
        ? usage.completion_tokens_details
        : {};
    const reasoningFromDetails = Number(completionDetails.reasoning_tokens);
    const reasoningFromRoot = Number(usage.reasoning_tokens);
    totalReasoning += Math.max(
      Number.isFinite(reasoningFromDetails) ? Math.trunc(reasoningFromDetails) : 0,
      Number.isFinite(reasoningFromRoot) ? Math.trunc(reasoningFromRoot) : 0,
      0,
    );
    const cacheCreationCandidates = [
      usage.cache_creation_input_tokens,
      usage.cache_creation_tokens,
      details.cache_creation_tokens,
      details.cache_creation_input_tokens,
    ];
    let responseCacheCreation = 0;
    let responseHasCacheCreation = false;
    for (const candidate of cacheCreationCandidates) {
      if (candidate === undefined || candidate === null) continue;
      const n = Number(candidate);
      if (!Number.isFinite(n)) continue;
      responseHasCacheCreation = true;
      responseCacheCreation = Math.max(responseCacheCreation, Math.trunc(n));
    }
    if (responseHasCacheCreation) {
      hasCacheCreationTokens = true;
      totalCacheCreation += responseCacheCreation;
    }
  };

  const addToolCallPiece = (toolCallsAcc, tc) => {
    if (!tc || typeof tc !== 'object') return;
    const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
    const rawIndex = Number(tc.index);
    let idx;
    if (Number.isInteger(rawIndex) && rawIndex >= 0) {
      idx = rawIndex;
    } else if (tc.id) {
      // Some OpenAI-compatible gateways omit `index`; keep distinct ids apart
      // instead of merging every parallel call into slot 0.
      const idText = String(tc.id);
      idx = undefined;
      for (const [key, value] of toolCallsAcc) {
        if (value.id === idText) {
          idx = key;
          break;
        }
      }
      if (idx === undefined) {
        idx = toolCallsAcc.size === 0 ? 0 : Math.max(...toolCallsAcc.keys()) + 1;
      }
    } else {
      idx = toolCallsAcc.size === 0 ? 0 : Math.max(...toolCallsAcc.keys());
    }
    let acc = toolCallsAcc.get(idx);
    if (!acc) {
      acc = { id: '', name: '', arguments: '' };
      toolCallsAcc.set(idx, acc);
    }
    if (tc.id) acc.id = String(tc.id);
    if (typeof fn.name === 'string' && fn.name) {
      // Function names normally arrive whole in the first chunk; tolerate both
      // duplicate snapshots and split fragments from non-standard gateways.
      if (!acc.name) acc.name = fn.name;
      else if (fn.name === acc.name) {
        // duplicate snapshot, keep as-is
      } else if (fn.name.startsWith(acc.name)) acc.name = fn.name;
      else if (!acc.name.startsWith(fn.name)) acc.name += fn.name;
    }
    if (typeof fn.arguments === 'string' && fn.arguments) {
      const piece = fn.arguments;
      if (acc.arguments && piece !== acc.arguments && piece.startsWith(acc.arguments)) {
        // Cumulative snapshot rather than an incremental delta.
        acc.arguments = piece;
      } else if (piece !== acc.arguments) {
        acc.arguments += piece;
      }
    }
  };

  const estimateCurrentTokens = () => {
    if (lastPromptTokens > 0) {
      return lastPromptTokens + estimateTokens(messages.slice(lastPromptBaseCount));
    }
    return estimateTokens(messages);
  };

  const maybeAutoCompact = async () => {
    if (autoCompactTokens === null || autoCompactTokens <= 0 || compacting) return;
    const preTokens = estimateCurrentTokens();
    if (preTokens < autoCompactTokens) return;
    compacting = true;
    try {
      const result = await compactMessages(messages, {
        endpoint,
        headers,
        model,
        fetchImpl: fetch,
      });
      if (!result.compacted) return;
      messages = result.messages;
      persistSessionHistory(histPath, messages);
      lastPromptTokens = 0;
      lastPromptBaseCount = 0;
      emit({
        type: 'compacted',
        sessionId,
        providerSessionId: safeSid,
        trigger: 'auto',
        preTokens,
        postTokens: result.postTokens,
        summary: result.summary.slice(0, 500),
      });
    } catch {
      // Compaction is best-effort and must never block the main conversation.
    } finally {
      compacting = false;
    }
  };

  const streamCompletion = async (includeTools) => {
    // Auto-compact before every model request (including inner tool-call rounds).
    await maybeAutoCompact();
    // Sliding idle timeout instead of a fixed wall-clock budget: abort only
    // after the stream stays silent for `idleTimeoutMs`, so long thinking
    // turns / large edits that keep producing bytes are never killed mid-way.
    // Uses AbortSignal.any so a session cancel (ctrl.signal) still aborts the
    // per-request controller transparently.
    const idleTimeoutMs = resolveStreamIdleTimeoutMs();
    let reqCtrl = null;
    let idleTimer = null;
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        try {
          reqCtrl?.abort(
            new Error(`DeepSeek 流式响应已静默超过 ${idleTimeoutMs}ms（空闲超时），请求被中止。`),
          );
        } catch {
          // ignore: controller may already be aborted
        }
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const sendRequest = async (attachReasoning) => {
      reqCtrl = new AbortController();
      const body = { model, messages, stream: true };
      if (includeTools && tools.length > 0) body.tools = tools;
      if (attachReasoning) body.reasoning_effort = reasoningEffort;
      lastRequestMessageCount = messages.length;
      // Arm before fetch(): waiting for the response headers counts toward
      // the idle budget, so a hung upstream cannot stall a turn forever.
      armIdleTimer();
      return fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.any([ctrl.signal, reqCtrl.signal]),
      });
    };

    const attachReasoning =
      Boolean(reasoningEffort) && !reasoningEffortUnsupportedSessions.has(sessionId);

    let resp;
    try {
      try {
        resp = await sendRequest(attachReasoning);
      } catch (exc) {
        if (ctrl.signal.aborted || !isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
        throw exc;
      }

      // Relay-compatibility guard: some endpoints (e.g. DeepSeek official API or
      // third-party gateways) reject the unknown `reasoning_effort` field with
      // 400/422. Only drop it, remember the session is unsupported, and retry
      // once when the error text actually names `reasoning_effort`; an unrelated
      // 400/422 must surface as-is instead of poisoning the session.
      let preReadErrorBody = null;
      if (attachReasoning && (resp.status === 400 || resp.status === 422)) {
        let errText = '';
        try {
          errText = await resp.text();
        } catch {
          if (ctrl.signal.aborted || !isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
          // ignore: body unreadable, surface the HTTP error below
        }
        if (/reasoning_effort/i.test(errText)) {
          reasoningEffortUnsupportedSessions.add(sessionId);
          try {
            resp = await sendRequest(false);
          } catch (exc) {
            if (ctrl.signal.aborted || !isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
            throw exc;
          }
        } else {
          preReadErrorBody = errText;
        }
      }

      if (resp.status >= 400) {
        const errBody = (preReadErrorBody ?? (await resp.text())).slice(0, 1000);
        emit({
          type: 'error',
          sessionId,
          code: 'API_ERROR',
          message: `HTTP ${resp.status}: ${errBody}`,
        });
        return { kind: 'error' };
      }

      let text = '';
      let reasoning = '';
      let finishReason = '';
      let sawContentDelta = false;
      let sawReasoningDelta = false;
      const toolCallsAcc = new Map();

      const stream = Readable.fromWeb(resp.body);
      const sse = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const rawLine of sse) {
          // Every arriving SSE line proves the stream is alive: restart the
          // sliding idle window so continuously streaming responses survive.
          armIdleTimer();
          if (!isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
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
          addUsage(chunk.usage);
          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          if (choices.length === 0) continue;
          const choice = choices[0] && typeof choices[0] === 'object' ? choices[0] : {};
          const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
          const contentPiece = typeof delta.content === 'string' ? delta.content : '';
          if (contentPiece) {
            text += contentPiece;
            sawContentDelta = true;
            emit({ type: 'assistant_delta', sessionId, text: contentPiece });
          }
          const reasoningPiece =
            typeof delta.reasoning_content === 'string'
              ? delta.reasoning_content
              : typeof delta.reasoning === 'string'
                ? delta.reasoning
                : '';
          if (reasoningPiece) {
            reasoning += reasoningPiece;
            sawReasoningDelta = true;
          }
          const deltaToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
          for (const tc of deltaToolCalls) addToolCallPiece(toolCallsAcc, tc);

          // A few OpenAI-compatible proxies ignore `stream: true` for the final
          // chunk and put the full payload under `message` instead of `delta`.
          const message = choice.message && typeof choice.message === 'object' ? choice.message : null;
          if (message) {
            if (!sawContentDelta && typeof message.content === 'string' && message.content) {
              text += message.content;
              sawContentDelta = true;
              emit({ type: 'assistant_delta', sessionId, text: message.content });
            }
            if (!sawReasoningDelta) {
              const messageReasoning =
                typeof message.reasoning_content === 'string'
                  ? message.reasoning_content
                  : typeof message.reasoning === 'string'
                    ? message.reasoning
                    : '';
              if (messageReasoning) {
                reasoning += messageReasoning;
                sawReasoningDelta = true;
              }
            }
            if (deltaToolCalls.length === 0 && Array.isArray(message.tool_calls)) {
              for (const tc of message.tool_calls) addToolCallPiece(toolCallsAcc, tc);
            }
          }

          if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
        }
      } finally {
        sse.close();
        stream.destroy();
      }

      const orderedIndices = Array.from(toolCallsAcc.keys()).sort((a, b) => a - b);
      return {
        kind: 'ok',
        text,
        reasoning,
        finishReason,
        toolCalls: orderedIndices.map((key) => toolCallsAcc.get(key)),
      };
    } finally {
      // Always disarm the idle timer: no stray timers or listener leaks after
      // success, early return, abort, or error.
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    }
  };

  const askModelToWrapUp = async (nudge) => {
    appendMessage({ role: 'user', content: nudge });
    const round = await streamCompletion(false);
    if (round.kind !== 'ok') return round;
    if (round.text.trim()) lastAssistantText = round.text;
    if (round.reasoning.trim()) lastReasoningText = round.reasoning;
    return round;
  };

  const emptyNudge =
    '你上一轮没有返回任何可用的回复，也没有发起工具调用。请继续完成任务：如需修改文件就调用工具写入；如果已经完成，请用文字给出明确的最终总结。';
  const lengthNudge =
    '上一条回复因输出长度限制被截断，请从中断处继续输出，不要重复已输出的内容。';
  const wrapUpNudge = `工具调用轮次已达到上限（${maxSteps} 步）。请不要再次调用任何工具，直接基于当前已完成的工作与已获取的信息，给出明确的最终结论与总结；如果任务尚未完成，请明确说明未完成的部分和下一步建议。`;

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (!isCurrentTurn(sessionId, turnToken)) return;

      const round = await streamCompletion(true);
      if (round.kind !== 'ok') return;

      if (round.text.trim()) lastAssistantText = round.text;
      if (round.reasoning.trim()) lastReasoningText = round.reasoning;
      const roundOutput = round.text.trim() ? round.text : round.reasoning.trim() ? round.reasoning : '';

      if (round.toolCalls.length === 0) {
        if (round.finishReason === 'length' && step + 1 < maxSteps && lengthContinuations < 2) {
          lengthContinuations += 1;
          continuationText += roundOutput;
          if (round.text.trim()) appendMessage({ role: 'assistant', content: round.text });
          appendMessage({ role: 'user', content: lengthNudge });
          continue;
        }

        if (roundOutput) {
          finalAssistantText = `${continuationText}${roundOutput}`;
          if (round.text.trim()) appendMessage({ role: 'assistant', content: round.text });
          break;
        }

        // No text and no tool call is NOT a completed turn: some models emit a
        // bare `finish_reason: "stop"` after a tool result. Give the model a
        // couple of chances to continue (with tools still available) instead
        // of falling back to a fake success.
        if (emptyRetries < 2 && step + 1 < maxSteps) {
          emptyRetries += 1;
          appendMessage({ role: 'user', content: emptyNudge });
          continue;
        }

        const retry = await askModelToWrapUp(
          '请不要再调用任何工具，直接根据当前已完成的工作给出明确的最终总结；如果任务尚未完成，请明确说明未完成的部分。',
        );
        if (retry.kind !== 'ok') return;
        if (retry.text.trim()) {
          finalAssistantText = `${continuationText}${retry.text}`;
          appendMessage({ role: 'assistant', content: retry.text });
        } else if (retry.reasoning.trim()) {
          finalAssistantText = `${continuationText}${retry.reasoning}`;
        } else {
          emptyResponseNotice =
            '模型本轮返回空响应，未生成最终总结；任务可能尚未完成，请继续下一轮。';
        }
        break;
      }

      // A malformed/truncated tool call must never be executed against the
      // workspace: it can silently write partial content with wrong arguments.
      const truncatedToolArgs =
        round.finishReason === 'length' &&
        round.toolCalls.some((tc) => {
          try {
            JSON.parse(tc.arguments || '{}');
            return false;
          } catch {
            return true;
          }
        });
      if (truncatedToolArgs) {
        if (round.text.trim()) appendMessage({ role: 'assistant', content: round.text });
        appendMessage({
          role: 'user',
          content: '上一条工具调用参数因输出长度限制被截断，请重新发起该工具调用并确保 JSON 参数完整。',
        });
        continue;
      }

      const orderedTcs = round.toolCalls;
      appendMessage({
        role: 'assistant',
        content: round.text || null,
        tool_calls: orderedTcs.map((tc, i) => ({
          id: tc.id || `call_${i}`,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments || '{}' },
        })),
      });

      const stepReadOnlyFlags = [];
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
        const isBlockedBrowserTool =
          blockedBrowserToolNames.has(tName) ||
          (perm === 'read-only' && hasBrowserMcp && isReadOnlyBlockedToolName(tName));
        const isBrowserTool = browserToolNames.has(tName) || isBlockedBrowserTool;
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
          if (perm === 'read-only' && isReadOnlyBlockedToolName(tName)) {
            [out, isErr] = [`${READ_ONLY_REFUSAL_PREFIX}只读模式下禁用浏览器内联代码工具 ${tName}。`, true];
          } else {
            [out, isErr] = await callBrowserTool(tName, tArgs, browserEnv);
          }
        } else if (hasSkillsMcp && SKILL_TOOL_NAMES.has(tName)) {
          [out, isErr] = await callSkillControlPlane(tName, tArgs, skillsEnv);
        } else if (hasSuperAgentMcp) {
          [out, isErr] = await callSuperAgentControlPlane(tName, tArgs, mcpEnv);
        } else {
          [out, isErr] = await execWorkspaceTool(tName, tArgs, cwd, {
            permissionLevel: perm,
            allowedScriptRoots: readOnlyScriptRoots,
            scratchDir,
          });
        }
        emit({
          type: 'tool_result',
          sessionId,
          callId,
          output: String(out).slice(0, 2000),
          isError: isErr,
        });
        appendMessage({ role: 'tool', tool_call_id: callId, content: String(out).slice(0, 8000) });
        const callIsSkillControl = hasSkillsMcp && SKILL_TOOL_NAMES.has(tName);
        stepReadOnlyFlags.push(
          callIsSkillControl ? true : isReadOnlyWorkspaceToolCall(tName, tArgs, cwd, readOnlyScriptRoots),
        );
      }
      // Soft reminder after 12 consecutive read-only steps: appended to
      // `messages` only — never an extra request, never aborts the loop.
      const streakUpdate = updateReadOnlyStreak(readOnlyStreak, stepReadOnlyFlags, {
        permissionLevel: perm,
      });
      readOnlyStreak = streakUpdate.streak;
      if (streakUpdate.nudge) appendMessage({ role: 'user', content: streakUpdate.nudge });

      // On the final allowed tool round, ask the model for a text-only
      // wrap-up after the tool results instead of silently ending.
      if (step === maxSteps - 1) stepLimitHit = true;
    }

    if (!finalAssistantText && stepLimitHit) {
      const wrap = await askModelToWrapUp(wrapUpNudge);
      if (wrap.kind !== 'ok') return;
      if (wrap.text.trim()) {
        finalAssistantText = `${continuationText}${wrap.text}`;
        appendMessage({ role: 'assistant', content: wrap.text });
      } else if (wrap.reasoning.trim()) {
        finalAssistantText = `${continuationText}${wrap.reasoning}`;
      } else {
        finalAssistantText = `已达到工具调用步数上限（${maxSteps} 步），未生成最终总结；任务可能尚未完成，请继续下一轮。`;
      }
    }

    if (!finalAssistantText) {
      finalAssistantText =
        lastAssistantText.trim() ||
        lastReasoningText.trim() ||
        emptyResponseNotice ||
        '本轮未收到模型最终总结，请检查执行状态。';
    }

    persistSessionHistory(histPath, messages);

    const summary =
      finalAssistantText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l) || '本轮未收到模型最终总结，请检查执行状态。';
    const turnCompletedEvent = {
      type: 'turn_completed',
      sessionId,
      providerSessionId: safeSid,
      text: finalAssistantText.trim() || summary.slice(0, 160),
      summary: summary.slice(0, 160),
      usage: {
        inputTokens: totalIn,
        outputTokens: totalOut,
        cacheReadTokens: totalCacheRead,
        ...(hasCacheCreationTokens ? { cacheCreationTokens: totalCacheCreation } : {}),
        reasoningTokens: totalReasoning,
        costUsd: null,
        // OpenAI/DeepSeek `prompt_tokens` already includes cached prompt tokens.
        inputIncludesCache: true,
      },
    };
    if (lastRequestContextTokens > 0) {
      turnCompletedEvent.contextTokens = lastRequestContextTokens;
      turnCompletedEvent.contextTokensScope = 'last-request';
    } else {
      turnCompletedEvent.contextTokensScope = 'turn-total';
    }
    emit(turnCompletedEvent);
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

/** Trim trailing slashes; default to the official DeepSeek host when unset. */
function resolveChatCompletionsBase(baseUrl) {
  return (String(baseUrl ?? '').trim() || 'https://api.deepseek.com').replace(/\/+$/, '');
}

/**
 * Build the chat-completions endpoint for a credential base URL.
 * - Root/bare base (`https://host`, `https://api.deepseek.com`) -> `/v1/chat/completions`.
 * - Explicit base path (`/v1`, `/api/paas/v4`, `/compatible-mode/v1`, `/v1beta/openai`)
 *   is preserved and only `/chat/completions` is appended.
 */
function resolveChatCompletionsEndpoint(baseUrl) {
  const trimmed = resolveChatCompletionsBase(baseUrl);
  try {
    const path = new URL(trimmed).pathname.replace(/\/+$/, '');
    if (!path) return `${trimmed}/v1/chat/completions`;
    return `${trimmed}/chat/completions`;
  } catch {
    return trimmed.endsWith('/v1')
      ? `${trimmed}/chat/completions`
      : `${trimmed}/v1/chat/completions`;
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

const isMainModule = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMainModule) {
  main();
}

export {
  DEFAULT_AUTO_COMPACT_TOKENS,
  resolveAutoCompactTokens,
  resolveProviderAutoCompactTokens,
  resolveChatCompletionsEndpoint,
  resolveShellSpec,
  buildShellGuidance,
  buildShellInvocation,
  mapDeepSeekReasoningEffort,
  runShellCommand,
  resolveScratchDir,
  killProcessTree,
  execWorkspaceTool,
  persistSessionHistory,
  checkReadOnlyCommand,
  isReadOnlyBlockedToolName,
  isReadOnlyWorkspaceToolCall,
  updateReadOnlyStreak,
};
