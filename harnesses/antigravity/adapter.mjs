// Super Agent Harness Adapter for Google Antigravity.
//
// Zero-dependency Node >= 22 ESM port of adapter.py. Speaks the same
// language-agnostic stdio JSONL protocol with @super-agent/node-runtime and
// preserves the local Antigravity CLI path 1:1:
//
//   - mode = "cli": invokes local Antigravity CLI (`agy -p ... --output-format
//                   stream-json`) reusing the user's logged-in account / Google
//                   AI Pro / Ultra entitlements, with per-session isolated
//                   plugin/MCP injection via `--add-dir` & `--settings`.
//
// The former Python-SDK mode (google-antigravity) is reported as unavailable:
// this adapter has no Python dependency. Switch to the `cli` mode to reuse the
// local `agy` login.

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';

/* ============================================================
   SMALL UTILITIES
   ============================================================ */

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const URL_RE = /https?:\/\/[^\s<>"'\u0060\u4e00-\u9fff]+/gu;
const AGY_ERROR_RE = /AGY_ERROR:\s*(\{.*\})/g;
const TIMEOUT = Symbol('timeout');

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

/** Python `splitlines()` approximation (handles \r\n, \r, \n). */
function splitLines(text) {
  return String(text ?? '').split(/\r\n|\r|\n/);
}

/** Python truthiness (empty string/array/object, 0, false, null are falsy). */
function pyTruthy(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errMessage(exc) {
  if (exc && typeof exc === 'object' && exc.message !== undefined) return String(exc.message);
  return String(exc);
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/* ============================================================
   CLI ERROR FORMATTING (verification / region / diagnostics)
   ============================================================ */

function extractAgyErrorInfo(text) {
  const cleaned = stripAnsi(text);
  let lastObj = null;
  const re = new RegExp(AGY_ERROR_RE.source, 'g');
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    const rawJson = match[1].trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (isPlainObject(parsed)) lastObj = parsed;
    } catch {
      // ignore malformed JSON payloads
    }
  }
  return lastObj;
}

function extractUrls(text) {
  const cleaned = stripAnsi(text);
  const urls = [];
  const seen = new Set();
  for (const match of cleaned.matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?)\]}'"]+$/g, '');
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

/**
 * Combine stdout error summary with stderr diagnostics (verification URLs &
 * AGY_ERROR JSON). Returns [code, message].
 */
function formatCliError(primaryMsg, stderrText, defaultCode = 'CLI_ERROR') {
  const primary = stripAnsi(primaryMsg || '').trim();
  const stderrClean = stripAnsi(stderrText || '').trim();
  const stderrErr = extractAgyErrorInfo(stderrClean);
  const primaryErr = extractAgyErrorInfo(primary);
  const agyErr = pyTruthy(stderrErr) ? stderrErr : pyTruthy(primaryErr) ? primaryErr : null;

  const stderrUrls = extractUrls(stderrClean);
  const primaryUrls = extractUrls(primary);
  const urls = stderrUrls.concat(primaryUrls.filter((u) => !stderrUrls.includes(u)));

  const shortError = agyErr ? String(pyTruthy(agyErr.short_error) ? agyErr.short_error : '').trim() : '';
  const status = agyErr ? String(pyTruthy(agyErr.status) ? agyErr.status : '').trim().toUpperCase() : '';
  const errorCode = agyErr ? agyErr.error_code : undefined;

  const combinedLower = `${primary}\n${shortError}\n${stderrClean}`.toLowerCase();
  const verifyUrl =
    urls.find(
      (u) => u.includes('accounts.google.com') || u.includes('signin') || u.includes('auth') || u.includes('verify'),
    ) || (urls.length ? urls[0] : null);
  const isVerification =
    combinedLower.includes('verification required') ||
    combinedLower.includes('verify your account') ||
    (status === 'PERMISSION_DENIED' && errorCode === 403 && shortError.toLowerCase().includes('verify')) ||
    Boolean(verifyUrl && verifyUrl.includes('accounts.google.com'));

  if (isVerification) {
    const reason = shortError || primary || 'PERMISSION_DENIED (403): Verify your account to continue.';
    const lines = [`Google 账号需要浏览器验证（${reason}）`];
    if (verifyUrl) {
      lines.push(`请在浏览器打开以下链接完成验证后重试：\n${verifyUrl}`);
    } else {
      lines.push('请在本机终端运行 agy 完成账号登录或验证后重试。');
    }
    return ['AUTH_VERIFICATION_REQUIRED', lines.join('\n')];
  }

  const isRegionBlocked =
    combinedLower.includes('user location is not supported') ||
    (combinedLower.includes('failed_precondition') && combinedLower.includes('location'));
  if (isRegionBlocked) {
    const reason = shortError || primary || 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
    const lines = [
      `当前出口地区不支持调用 Google API（${reason}）`,
      '请确认代理已开启（系统代理或 TUN 模式）且节点位于美国、日本、新加坡等支持地区（避开香港/中国大陆节点）后重试。',
    ];
    return ['REGION_NOT_SUPPORTED', lines.join('\n')];
  }

  const parts = [];
  if (primary) parts.push(primary);
  if (shortError && !primary.includes(shortError)) parts.push(shortError);

  if (parts.length === 0 && stderrClean) {
    parts.push(stderrClean.slice(-1500));
  } else if (stderrClean) {
    const extraLines = [];
    const existing = parts.join('\n');
    for (const rawL of splitLines(stderrClean)) {
      const l = rawL.trim();
      if (!l || l.startsWith('AGY_ERROR:')) continue;
      if (l.startsWith('error:') && existing.includes(l.slice(6).trim())) continue;
      if (existing.includes(l)) continue;
      extraLines.push(l);
    }
    if (extraLines.length) parts.push(extraLines.slice(-8).join('\n'));
  }

  const msg = parts.join('\n').trim() || 'agy 执行失败';
  return [defaultCode, msg.slice(0, 1500)];
}

/* ============================================================
   WINDOWS PATH / PROXY HELPERS
   ============================================================ */

/** Python os.path.expandvars equivalent. */
function expandVars(input) {
  const src = String(input ?? '');
  const expandDollar = (s) =>
    s
      .replace(/\$\{([^}]+)\}/g, (m, name) => (process.env[name] !== undefined ? process.env[name] : m))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name) => (process.env[name] !== undefined ? process.env[name] : m));
  if (process.platform === 'win32') {
    return expandDollar(
      src.replace(/%([^%]+)%/g, (m, name) => (process.env[name] !== undefined ? process.env[name] : m)),
    );
  }
  return expandDollar(src);
}

/** Read a registry value via `reg.exe query`, mirroring winreg.QueryValueEx. */
function regQuery(key, valueName) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg.exe', ['query', key, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of splitLines(out)) {
      const m = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/);
      if (m && m[1].toLowerCase() === valueName.toLowerCase()) return m[2];
    }
  } catch {
    return null;
  }
  return null;
}

/** Merge live Windows Registry User+Machine PATH with current process PATH. */
function getFreshWindowsPath() {
  const cur = process.env.PATH || '';
  if (process.platform !== 'win32') return cur;
  try {
    const parts = [];
    const keys = [
      'HKCU\\Environment',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    ];
    for (const key of keys) {
      const val = regQuery(key, 'Path');
      if (typeof val === 'string' && val.trim()) parts.push(expandVars(val));
    }
    if (cur) parts.push(cur);
    const seen = new Set();
    const merged = [];
    for (const p of parts.join(';').split(';')) {
      const pClean = p.trim();
      const key = pClean.toLowerCase();
      if (pClean && !seen.has(key)) {
        seen.add(key);
        merged.push(pClean);
      }
    }
    return merged.join(';');
  } catch {
    return cur;
  }
}

function normalizeProxyUrl(raw, defaultScheme = 'http') {
  const val = String(raw ?? '').trim();
  if (!val) return '';
  if (val.includes('://')) return val;
  return `${defaultScheme}://${val}`;
}

/** Parse Windows Internet Settings ProxyServer string into proxy env entries. */
function parseWindowsProxyServer(proxyServer) {
  const raw = String(proxyServer ?? '').trim();
  if (!raw) return {};

  if (!raw.includes('=')) {
    const url = normalizeProxyUrl(raw, 'http');
    return url ? { http: url, https: url } : {};
  }

  const parsed = {};
  for (const item of raw.split(';')) {
    const part = item.trim();
    if (!part || !part.includes('=')) continue;
    const eq = part.indexOf('=');
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!val) continue;
    if (key === 'http' || key === 'https') {
      // Windows `https=host:port` specifies an HTTP CONNECT proxy for HTTPS traffic.
      parsed[key] = normalizeProxyUrl(val, 'http');
    } else if (key === 'socks' || key === 'socks5' || key === 'socks4') {
      parsed.socks = normalizeProxyUrl(val, 'socks5');
    }
  }

  const result = {};
  if (parsed.http) result.http = parsed.http;
  if (parsed.https) result.https = parsed.https;
  else if (parsed.http) result.https = parsed.http;

  if (Object.keys(result).length === 0 && parsed.socks) {
    result.http = parsed.socks;
    result.https = parsed.socks;
    result.all = parsed.socks;
  }
  return result;
}

/** Read live Windows HKCU Internet Settings proxy if enabled. */
function getWindowsSystemProxy() {
  if (process.platform !== 'win32') return {};
  try {
    const settingsKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const enabledRaw = regQuery(settingsKey, 'ProxyEnable');
    if (enabledRaw === null) return {};
    if (!Number(enabledRaw)) return {};
    const server = regQuery(settingsKey, 'ProxyServer');
    if (typeof server !== 'string' || !server.trim()) return {};
    return parseWindowsProxyServer(server);
  } catch {
    return {};
  }
}

/** Build subprocess environment with fresh PATH and Windows system proxy fallback. */
function buildCliEnv() {
  const env = { ...process.env };
  env.PATH = getFreshWindowsPath();

  const hasExplicitProxy = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'].some(
    (k) => String(env[k] ?? '').trim() !== '',
  );
  if (!hasExplicitProxy) {
    const sysProxy = getWindowsSystemProxy();
    if (sysProxy && Object.keys(sysProxy).length) {
      if (sysProxy.http) {
        env.HTTP_PROXY = sysProxy.http;
        env.http_proxy = sysProxy.http;
      }
      if (sysProxy.https) {
        env.HTTPS_PROXY = sysProxy.https;
        env.https_proxy = sysProxy.https;
      }
      if (sysProxy.all) {
        env.ALL_PROXY = sysProxy.all;
        env.all_proxy = sysProxy.all;
      }

      const existingNoProxy = env.NO_PROXY || env.no_proxy || '';
      const noProxyItems = existingNoProxy
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      for (const localEntry of ['127.0.0.1', 'localhost', '::1']) {
        if (!noProxyItems.includes(localEntry)) noProxyItems.push(localEntry);
      }
      const mergedNoProxy = noProxyItems.join(',');
      env.NO_PROXY = mergedNoProxy;
      env.no_proxy = mergedNoProxy;
    }
  }

  return env;
}

/* ============================================================
   BINARY DISCOVERY
   ============================================================ */

function accessOk(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function getPathExts() {
  const raw = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  return ['', ...raw.split(';').filter(Boolean)];
}

/** Approximate shutil.which(name, path=...). */
function which(name, pathStr) {
  if (!name) return null;
  const isWin = process.platform === 'win32';
  if (name.includes('/') || (isWin && name.includes('\\'))) {
    return accessOk(name) ? name : null;
  }
  const dirs = String(pathStr || '')
    .split(path.delimiter)
    .filter((d) => d !== '');
  const exts = isWin ? getPathExts() : [''];
  const hasExt = isWin && path.extname(name) !== '';
  for (const dir of dirs) {
    const base = path.join(dir, name);
    const candidates = hasExt ? [base] : exts.map((e) => base + e);
    for (const candidate of candidates) {
      if (accessOk(candidate)) return candidate;
    }
  }
  return null;
}

function findAgyBinary(cliPath) {
  const freshPath = getFreshWindowsPath();

  if (cliPath && String(cliPath).trim()) {
    const custom = expandVars(String(cliPath).trim());
    if (fs.existsSync(custom)) return custom;
    const found = which(custom, freshPath);
    if (found) return found;
    return custom;
  }

  for (const name of ['agy', 'agy.exe', 'agy.cmd']) {
    const found = which(name, freshPath);
    if (found) return found;
  }

  if (process.platform === 'win32') {
    const candidates = [
      '%LOCALAPPDATA%\\agy\\bin\\agy.exe',
      '%LOCALAPPDATA%\\agy\\bin\\agy.cmd',
      '%LOCALAPPDATA%\\Programs\\Antigravity\\agy.exe',
      '%USERPROFILE%\\.local\\bin\\agy.exe',
      '%APPDATA%\\npm\\agy.cmd',
    ].map((p) => expandVars(p));
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }

  return null;
}

/* ============================================================
   SPAWN HELPERS (Windows .exe / .cmd compatibility)
   ============================================================ */

function isBatchFile(bin) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
}

/**
 * Build a cmd.exe command line, double-quoting every token so paths with
 * spaces and cmd metacharacters (& | < > ^) are passed literally.
 */
function buildBatchCommandLine(bin, args) {
  return [bin, ...args]
    .map((token) => {
      const s = String(token);
      return `"${s.replace(/"/g, '\\"')}"`;
    })
    .join(' ');
}

/** Spawn a CLI, transparently wrapping .cmd/.bat via cmd.exe /d /s /c. */
function spawnCli(bin, args, opts) {
  if (isBatchFile(bin)) {
    // Outer quotes are stripped by `cmd /s`, leaving the individually quoted tokens.
    const cmdLine = `"${buildBatchCommandLine(bin, args)}"`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
      ...opts,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawn(bin, args, { ...opts, windowsHide: true });
}

function spawnSyncCli(bin, args, opts) {
  if (isBatchFile(bin)) {
    const cmdLine = `"${buildBatchCommandLine(bin, args)}"`;
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
      ...opts,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawnSync(bin, args, { ...opts, windowsHide: true });
}

/* ============================================================
   PROBE
   ============================================================ */

function probeCli(cliPath) {
  const binary = findAgyBinary(cliPath);
  if (!binary || !fs.existsSync(binary)) {
    return {
      cliStatus: {
        ok: false,
        binary: cliPath || 'agy',
        message: '未找到本机 agy CLI。请先安装 Antigravity CLI 并执行 agy 登录，或在上方填写 agy.exe 绝对路径。',
      },
      models: [],
    };
  }

  const env = buildCliEnv();

  let version;
  const ver = spawnSyncCli(binary, ['--version'], { env, timeout: 10_000, encoding: 'utf8' });
  if (ver.error) {
    return {
      cliStatus: { ok: false, binary, message: `无法执行 ${binary}: ${errMessage(ver.error)}` },
      models: [],
    };
  }
  const versionLines = (ver.stdout || ver.stderr || '').trim().split(/\r\n|\r|\n/);
  version = versionLines.length && versionLines[0].trim() ? versionLines[0].trim() : 'installed';
  const verRc = ver.status === null ? 'None' : ver.status;
  if (ver.status !== 0) {
    return {
      cliStatus: { ok: false, binary, message: `agy --version 失败 (${verRc}): ${version}` },
      models: [],
    };
  }

  const models = [];
  try {
    const m = spawnSyncCli(binary, ['models'], { env, timeout: 15_000, encoding: 'utf8' });
    if (!m.error) {
      const rawOut = (m.stdout || '').trim();
      const rawErr = (m.stderr || '').trim();
      const mRc = m.status === null ? -1 : m.status;
      const probeErrText = mRc !== 0 ? `${rawErr}\n${rawOut}`.trim() : rawErr;
      if (
        mRc !== 0 ||
        extractAgyErrorInfo(probeErrText) !== null ||
        probeErrText.toLowerCase().includes('verification required') ||
        probeErrText.toLowerCase().includes('verify your account')
      ) {
        const [, errMsg] = formatCliError('', probeErrText, 'CLI_ERROR');
        return {
          cliStatus: { ok: false, binary, version, message: errMsg },
          models: [],
        };
      }
      const seen = new Set();
      for (const line of splitLines(rawOut)) {
        const cleaned = stripAnsi(line).trim();
        if (!cleaned) continue;
        const lower = cleaned.toLowerCase();
        if (
          lower.startsWith('fetching') ||
          lower.startsWith('model') ||
          lower.startsWith('---') ||
          lower.startsWith('===')
        ) {
          continue;
        }
        let mid;
        let mname;
        if (cleaned.includes('\t')) {
          const idx = cleaned.indexOf('\t');
          mid = cleaned.slice(0, idx).trim();
          mname = cleaned.slice(idx + 1).trim();
        } else {
          const stripped = cleaned.replace(/^[*\-\u2022> ]+/, '');
          const match = stripped.match(/^(\S+)(?:\s+(.*))?$/s);
          mid = match ? match[1] : stripped;
          mname = match && match[2] !== undefined ? match[2] : mid;
        }
        if (mid && /^[a-zA-Z0-9._:/-]+$/.test(mid) && !seen.has(mid)) {
          seen.add(mid);
          models.push({ id: mid, name: mname || mid, source: 'detected' });
        }
      }
    }
  } catch {
    // ignore model listing failures (matches Python `except: pass`)
  }

  return {
    cliStatus: {
      ok: true,
      binary,
      version,
      message: `本机 agy CLI 可用 (${version})，已发现 ${models.length} 个模型`,
    },
    models,
  };
}

function probeSdk() {
  return {
    cliStatus: {
      ok: false,
      binary: 'google-antigravity (Python SDK)',
      message: 'Node 运行时已不再内置 google-antigravity Python SDK，请切换为「本机 CLI」模式复用本机 agy 登录态。',
    },
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', source: 'detected' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', source: 'detected' },
    ],
  };
}

/* ============================================================
   SESSION OVERLAY (per-session plugin / MCP / rules / attachments)
   ============================================================ */

/**
 * Write `content` to `filePath` only when it actually differs from what is
 * already on disk. Rewriting byte-identical overlay files every turn bumps
 * their mtime, which invalidates the provider-side Prompt Cache for the
 * injected plugin/rules prefix (each turn would then re-read the whole
 * context at full price). Skipping the write keeps mtime - and the cache -
 * stable across turns.
 *
 * Returns true when a write happened, false when the on-disk file was identical.
 */
function writeFileIfChanged(filePath, content) {
  try {
    const existing = fs.readFileSync(filePath, 'utf8');
    if (existing === content) return false;
  } catch {
    // missing / unreadable file: fall through and write it fresh
  }
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

function isSuperAgentMcpServerName(name) {
  return name === 'super_agent' || name === 'super-agent';
}

function isGlobalSuperAgentMcpConfig(cfg) {
  return isPlainObject(cfg) && isPlainObject(cfg.env) && cfg.env.SUPER_AGENT_MCP_ROLE === 'global';
}

function stageSessionOverlay(sessionId, mcpServers, systemAppend, attachments = null) {
  const hasMcp = isPlainObject(mcpServers) && Object.keys(mcpServers).length > 0;
  const superAgentEntries = hasMcp
    ? Object.entries(mcpServers).filter(([srvName]) => isSuperAgentMcpServerName(srvName))
    : [];
  const isGlobalRole = superAgentEntries.some(([, cfg]) => isGlobalSuperAgentMcpConfig(cfg));
  const hasSys = Boolean(String(systemAppend ?? '').trim());
  const validAtts = (attachments || []).filter(
    (a) => isPlainObject(a) && typeof a.filePath === 'string' && fs.existsSync(a.filePath),
  );
  if (!hasMcp && !hasSys && validAtts.length === 0) return [null, null, []];

  const safeSid = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_');
  const pluginName = 'super-agent-runtime';
  const overlayRoot = path.join(os.tmpdir(), 'super-agent-agy', safeSid);
  const pluginDir = path.join(overlayRoot, '.agents', 'plugins', pluginName);
  const rulesDir = path.join(pluginDir, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });

  writeFileIfChanged(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: pluginName }, null, 2));

  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  let settingsPath = null;

  if (hasMcp) {
    const normalizedServers = {};
    const allowRules = [];
    for (const [srvName, cfg] of Object.entries(mcpServers)) {
      if (!isPlainObject(cfg)) continue;
      const effectiveSrvName = isSuperAgentMcpServerName(srvName)
        ? isGlobalSuperAgentMcpConfig(cfg)
          ? 'pelican'
          : 'super_agent'
        : srvName;
      const entry = {
        command: cfg.command !== undefined ? cfg.command : '',
        args: cfg.args || [],
      };
      if (isPlainObject(cfg.env) && Object.keys(cfg.env).length > 0) entry.env = cfg.env;
      normalizedServers[effectiveSrvName] = entry;
      allowRules.push(`mcp(${pluginName}_${effectiveSrvName}/*)`);
      allowRules.push(`mcp(${effectiveSrvName}/*)`);
    }

    writeFileIfChanged(mcpPath, JSON.stringify({ mcpServers: normalizedServers }, null, 2));

    settingsPath = path.join(overlayRoot, 'settings.json');
    writeFileIfChanged(settingsPath, JSON.stringify({ permissions: { allow: allowRules } }, null, 2));
  } else if (fs.existsSync(mcpPath)) {
    try {
      fs.unlinkSync(mcpPath);
    } catch {
      // ignore
    }
  }

  const agentsMdPath = path.join(rulesDir, 'AGENTS.md');
  if (hasSys || hasMcp) {
    const sections = [];
    if (hasSys) sections.push(String(systemAppend).trim());
    if (hasMcp && superAgentEntries.length > 0) {
      const serverName = `${pluginName}_${isGlobalRole ? 'pelican' : 'super_agent'}`;
      const scopeLabel = isGlobalRole ? '所有跨项目协作动作' : '所有编排与派单动作';
      const toolsLine = isGlobalRole
        ? '`list_projects_metadata`、`inspect_project_commander`、`dispatch_to_project_commander`'
        : '`list_nodes_and_capabilities`、`dispatch_operator`、`send_to_operator`、`inspect_operator`、`merge_operator_branch`、`stop_operator`';
      sections.push(
        [
          '## Super Agent 调度工具铁律（Antigravity 运行时）',
          `- ${scopeLabel}一律通过 \`call_mcp_tool\` 调用 MCP 服务器 \`${serverName}\` 下的工具：${toolsLine}。`,
          '- **严禁**调用 Antigravity 内置的 `invoke_subagent`、`define_subagent`、`run_workflow` 或 `swarm` 来替代 Operator（内置子代理会在单轮命令结束时被强制取消，且无法在 Super Agent 侧边栏追踪与合并分支）。',
        ].join('\n'),
      );
    }
    writeFileIfChanged(agentsMdPath, `${sections.join('\n\n')}\n`);
  } else if (fs.existsSync(agentsMdPath)) {
    try {
      fs.unlinkSync(agentsMdPath);
    } catch {
      // ignore
    }
  }

  const stagedAttachments = [];
  if (validAtts.length) {
    const attDir = path.join(overlayRoot, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    for (const att of validAtts) {
      const srcPath = String(att.filePath);
      const baseName = path.basename(srcPath);
      const dstPath = path.join(attDir, baseName);
      try {
        fs.copyFileSync(srcPath, dstPath);
        try {
          const st = fs.statSync(srcPath);
          fs.utimesSync(dstPath, st.atime, st.mtime);
        } catch {
          // timestamps are best-effort (copy2 parity)
        }
        stagedAttachments.push(dstPath);
      } catch {
        stagedAttachments.push(srcPath);
      }
    }
  }

  return [overlayRoot, settingsPath, stagedAttachments];
}

/* ============================================================
   TOOL EVENT FORMATTING
   ============================================================ */

function formatToolCall(toolName, toolInfo) {
  const params = isPlainObject(toolInfo.parameters) ? toolInfo.parameters : {};

  if (toolName === 'call_mcp_tool' && pyTruthy(params)) {
    const mcpTool = String(pyTruthy(params.ToolName) ? params.ToolName : 'call_mcp_tool');
    const mcpArgs = params.Arguments;
    const displayName = `mcp · ${mcpTool}`;
    if (isPlainObject(mcpArgs) && pyTruthy(mcpArgs)) {
      return [displayName, JSON.stringify(mcpArgs).slice(0, 300)];
    }
    return [displayName, ''];
  }

  if (toolName === 'run_command' && typeof params.CommandLine === 'string') {
    return [toolName, params.CommandLine.slice(0, 300)];
  }

  for (const key of ['Path', 'AbsolutePath', 'TargetFile', 'Query', 'SearchPath', 'Url', 'Prompt']) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return [toolName, val.trim().slice(0, 300)];
  }

  if (pyTruthy(params)) return [toolName, JSON.stringify(params).slice(0, 300)];
  return [toolName, ''];
}

function extractToolOutput(toolInfo) {
  const errObj = toolInfo.error;
  let errMsg = '';
  if (isPlainObject(errObj)) {
    errMsg = String(pyTruthy(errObj.message) ? errObj.message : JSON.stringify(errObj));
  } else if (typeof errObj === 'string') {
    errMsg = errObj;
  }

  const outVal = toolInfo.output;
  let outStr = '';
  if (typeof outVal === 'string') outStr = outVal;
  else if (outVal !== null && outVal !== undefined) outStr = JSON.stringify(outVal);

  let combined;
  if (errMsg && !outStr.includes(errMsg)) {
    combined = outStr ? `${outStr}\n${errMsg}`.trim() : errMsg;
  } else {
    combined = outStr || errMsg;
  }

  return [combined.slice(0, 2000), Boolean(errMsg)];
}

/* ============================================================
   TURN REGISTRY (cancel / preemption)
   ============================================================ */

const activeTasks = new Map(); // sessionId -> { token, proc }
// `agy` reports usage as a running total for the whole provider conversation
// (including resumed turns), not as per-turn increments. Keep the last snapshot
// per conversation so `turn_completed` emits only this turn's delta; the server
// adds turn usages together.
const lastConversationUsage = new Map(); // conversationId -> { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, reasoningTokens }

const CACHE_CREATION_USAGE_KEYS = [
  'cache_creation_tokens',
  'cacheCreationTokens',
  'cache_creation_input_tokens',
  'cacheCreationInputTokens',
];
const REASONING_USAGE_KEYS = [
  'reasoning_tokens',
  'reasoningTokens',
  'thought_tokens',
  'thoughtTokens',
];

function pickUsageToken(usage, keys) {
  if (!isPlainObject(usage)) return undefined;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const value = usage[key];
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.trunc(n));
  }
  return undefined;
}

function normalizeTranscriptUsage(raw) {
  if (!isPlainObject(raw)) return null;
  const nestedCompletion =
    raw.completion_tokens_details && typeof raw.completion_tokens_details === 'object'
      ? raw.completion_tokens_details
      : null;
  const values = {
    inputTokens: pickUsageToken(raw, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']),
    outputTokens: pickUsageToken(raw, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']),
    cacheReadTokens: pickUsageToken(raw, [
      'cache_read_tokens',
      'cacheReadTokens',
      'cache_read_input_tokens',
      'cacheReadInputTokens',
      'cached_input_tokens',
      'cached_tokens',
    ]),
    cacheCreationTokens: pickUsageToken(raw, CACHE_CREATION_USAGE_KEYS),
    reasoningTokens: pickUsageToken(raw, REASONING_USAGE_KEYS),
  };
  if (values.reasoningTokens === undefined && nestedCompletion) {
    values.reasoningTokens = pickUsageToken(nestedCompletion, ['reasoning_tokens', 'reasoningTokens']);
  }
  if (Object.values(values).every((v) => v === undefined)) return null;
  return {
    inputTokens: values.inputTokens ?? 0,
    outputTokens: values.outputTokens ?? 0,
    cacheReadTokens: values.cacheReadTokens ?? 0,
    cacheCreationTokens: values.cacheCreationTokens ?? 0,
    reasoningTokens: values.reasoningTokens ?? 0,
  };
}

function sumTranscriptSnapshots(snapshots) {
  const total = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
  };
  for (const snap of snapshots) {
    total.inputTokens += snap.inputTokens;
    total.outputTokens += snap.outputTokens;
    total.cacheReadTokens += snap.cacheReadTokens;
    total.cacheCreationTokens += snap.cacheCreationTokens;
    total.reasoningTokens += snap.reasoningTokens;
  }
  return total;
}

function extractUsageFromTranscriptRoot(root) {
  const snapshots = [];
  let visited = 0;
  const usageKeys = new Set(['usage', 'token_usage', 'usage_metadata']);
  const cumulativeKeys = new Set([
    'total_usage',
    'cumulative_usage',
    'conversation_usage',
    'session_usage',
  ]);

  const visit = (node, depth, cumulativeContext) => {
    if (depth > 24 || visited > 50_000) return;
    visited += 1;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1, cumulativeContext);
      return;
    }
    if (!isPlainObject(node)) return;
    const eventName = String(node.event ?? node.type ?? node.kind ?? '').toLowerCase();
    const isResultEvent = cumulativeContext || eventName === 'result' || eventName.endsWith('.result');
    const markedCumulative =
      node.cumulative === true ||
      node.is_cumulative === true ||
      node.isCumulative === true;

    for (const key of usageKeys) {
      if (!isPlainObject(node[key])) continue;
      const snap = normalizeTranscriptUsage(node[key]);
      if (snap) snapshots.push({ ...snap, cumulative: isResultEvent || markedCumulative });
    }
    for (const key of cumulativeKeys) {
      if (!isPlainObject(node[key])) continue;
      const snap = normalizeTranscriptUsage(node[key]);
      if (snap) snapshots.push({ ...snap, cumulative: true });
    }
    // Some transcripts store token fields directly on a message/record object
    // instead of nesting them under `usage`.
    const hasNestedUsage = [...usageKeys, ...cumulativeKeys].some((key) => isPlainObject(node[key]));
    if (!hasNestedUsage) {
      const directSnap = normalizeTranscriptUsage(node);
      if (directSnap) snapshots.push({ ...directSnap, cumulative: isResultEvent || markedCumulative });
    }

    for (const [key, value] of Object.entries(node)) {
      if (usageKeys.has(key) || cumulativeKeys.has(key)) continue;
      if (Array.isArray(value) || isPlainObject(value)) {
        visit(value, depth + 1, isResultEvent || markedCumulative);
      }
    }
  };

  visit(root, 0, false);
  if (snapshots.length === 0) return null;
  const cumulative = snapshots.filter((s) => s.cumulative);
  if (cumulative.length > 0) {
    const last = cumulative[cumulative.length - 1];
    return {
      inputTokens: last.inputTokens,
      outputTokens: last.outputTokens,
      cacheReadTokens: last.cacheReadTokens,
      cacheCreationTokens: last.cacheCreationTokens,
      reasoningTokens: last.reasoningTokens,
    };
  }
  return sumTranscriptSnapshots(snapshots);
}

function parseTranscriptUsageContent(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  let root = null;
  try {
    root = JSON.parse(raw);
  } catch {
    const lines = [];
    for (const line of splitLines(raw)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        lines.push(JSON.parse(trimmed));
      } catch {
        // ignore non-JSON transcript noise
      }
    }
    if (lines.length === 0) return null;
    root = lines;
  }
  return extractUsageFromTranscriptRoot(root);
}

function isTranscriptFileName(name, conversationId) {
  if (!/\.(json|jsonl|ndjson)$/i.test(name)) return false;
  const lower = name.toLowerCase();
  const id = String(conversationId).toLowerCase();
  if (!id) return false;
  return (
    lower === id ||
    lower.startsWith(`${id}.`) ||
    lower.startsWith(`conversation-${id}`) ||
    lower.startsWith(`conversation_${id}`) ||
    lower.includes(id)
  );
}

function findTranscriptInDir(dir, conversationId, depth = 0, budget = { count: 0 }) {
  if (!dir || depth > 3 || budget.count > 2000) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = [];
  const subdirs = [];
  for (const entry of entries) {
    budget.count += 1;
    if (budget.count > 2000) break;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) files.push(full);
    else if (entry.isDirectory()) subdirs.push(full);
  }
  const directNames = [
    `${conversationId}.json`,
    `${conversationId}.jsonl`,
    `${conversationId}.ndjson`,
  ];
  for (const name of directNames) {
    const candidate = path.join(dir, name);
    if (files.some((f) => path.resolve(f) === path.resolve(candidate))) return candidate;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue searching
    }
  }
  for (const file of files) {
    if (isTranscriptFileName(path.basename(file), conversationId)) return file;
  }
  for (const sub of subdirs) {
    if (isTranscriptFileName(`${path.basename(sub)}.json`, conversationId) || path.basename(sub) === conversationId) {
      const found = findTranscriptInDir(sub, conversationId, depth + 1, budget);
      if (found) return found;
    }
  }
  for (const sub of subdirs) {
    const found = findTranscriptInDir(sub, conversationId, depth + 1, budget);
    if (found) return found;
  }
  return null;
}

function expandTranscriptPathTemplate(raw, conversationId) {
  const expanded = expandVars(String(raw ?? '').trim());
  return expanded.replace(/\{\s*(conversationId|conversation_id|id)\s*\}/g, conversationId);
}

function findTranscriptFile(conversationId, cmd, provider) {
  const id = String(conversationId ?? '').trim();
  if (!id) return null;

  const explicitPaths = [
    provider && provider.transcriptPath,
    isPlainObject(cmd) && cmd.transcriptPath,
    process.env.AGY_TRANSCRIPT_PATH,
    process.env.SUPER_AGENT_AGY_TRANSCRIPT_PATH,
  ];
  for (const raw of explicitPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const candidatePath = expandTranscriptPathTemplate(raw, id);
    try {
      if (fs.statSync(candidatePath).isFile()) return candidatePath;
      if (fs.statSync(candidatePath).isDirectory()) {
        const found = findTranscriptInDir(candidatePath, id);
        if (found) return found;
      }
    } catch {
      // not an existing file/dir; try as directory template below
    }
  }

  if (isPlainObject(cmd) && typeof cmd.cwd === 'string' && cmd.cwd.trim()) {
    const cwdDir = path.resolve(expandVars(cmd.cwd.trim()));
    for (const ext of ['.json', '.jsonl', '.ndjson']) {
      const candidate = path.join(cwdDir, `${id}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep searching
      }
    }
  }

  const dirs = [];
  const explicitDirs = [
    provider && provider.transcriptDir,
    isPlainObject(cmd) && cmd.transcriptDir,
    process.env.AGY_TRANSCRIPT_DIR,
    process.env.SUPER_AGENT_AGY_TRANSCRIPT_DIR,
    process.env.ANTIGRAVITY_TRANSCRIPT_DIR,
  ];
  for (const raw of explicitDirs) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    dirs.push(expandTranscriptPathTemplate(raw, id));
  }

  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  if (home) {
    for (const rel of [
      '.antigravity/conversations',
      '.antigravity/conv',
      '.antigravity/cli/conversations',
      '.antigravity',
      '.agy/conversations',
      '.agy/conv',
      '.agy/sessions',
      '.agy',
      '.config/agy/conversations',
      '.config/agy',
      '.config/antigravity/conversations',
      '.config/antigravity/cli/conversations',
      '.config/antigravity',
      '.local/share/agy/conversations',
      '.local/share/agy',
      '.local/share/antigravity/conversations',
      '.local/share/antigravity',
      '.gemini/antigravity/conversations',
      '.gemini/antigravity',
      '.gemini/agy/conversations',
      '.gemini/agy',
    ]) {
      dirs.push(path.join(home, rel));
    }
  }
  for (const key of ['AGY_HOME', 'ANTIGRAVITY_HOME']) {
    const raw = process.env[key];
    if (typeof raw === 'string' && raw.trim()) {
      const base = expandVars(raw.trim());
      dirs.push(base, path.join(base, 'conversations'), path.join(base, 'sessions'));
    }
  }
  for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
    if (typeof base !== 'string' || !base.trim()) continue;
    dirs.push(
      path.join(base, 'agy', 'conversations'),
      path.join(base, 'agy'),
      path.join(base, 'antigravity', 'conversations'),
      path.join(base, 'antigravity'),
      path.join(base, 'Antigravity', 'conversations'),
      path.join(base, 'Antigravity'),
    );
  }
  for (const base of [process.env.XDG_DATA_HOME, process.env.XDG_CONFIG_HOME]) {
    if (typeof base !== 'string' || !base.trim()) continue;
    dirs.push(
      path.join(base, 'agy', 'conversations'),
      path.join(base, 'agy'),
      path.join(base, 'antigravity', 'conversations'),
      path.join(base, 'antigravity'),
    );
  }
  // Also allow a transcript dropped next to the configured CLI or in the
  // session working directory (common in tests and portable installs).
  if (provider && typeof provider.cliPath === 'string' && provider.cliPath.trim()) {
    const cliDir = path.dirname(expandVars(provider.cliPath.trim()));
    dirs.push(cliDir, path.join(cliDir, '.agy', 'conversations'), path.join(cliDir, '.antigravity', 'conversations'));
  }
  if (isPlainObject(cmd) && typeof cmd.cwd === 'string' && cmd.cwd.trim()) {
    const cwd = path.resolve(expandVars(cmd.cwd.trim()));
    dirs.push(path.join(cwd, '.agy', 'conversations'), path.join(cwd, '.antigravity', 'conversations'));
  }

  const seen = new Set();
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const found = findTranscriptInDir(resolved, id);
    if (found) return found;
  }
  return null;
}

function readTranscriptUsage(conversationId, cmd, provider) {
  try {
    const filePath = findTranscriptFile(conversationId, cmd, provider);
    if (!filePath) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    return parseTranscriptUsageContent(content);
  } catch {
    return null;
  }
}

// Upper bound for a plausible single-request context window. Cumulative
// conversation totals (e.g. 39M tokens) must never be mistaken for a single
// request's context size.
const MAX_SANE_CONTEXT_TOKENS = 2_000_000;
let turnSeq = 0;

function isCurrentTurn(sessionId, token) {
  const cur = activeTasks.get(sessionId);
  return cur !== undefined && cur.token === token;
}

function terminateExistingTask(sessionId) {
  const prev = activeTasks.get(sessionId);
  activeTasks.delete(sessionId);
  if (prev && prev.proc) killProcessTree(prev.proc);
}

/**
 * Kill a spawned CLI and all its descendants. On Windows a `.cmd`/`.bat` shim
 * is launched through cmd.exe, so killing only the wrapper would leave the
 * real agy process alive; `taskkill /T /F` tears down the whole tree.
 */
function killProcessTree(proc) {
  if (!proc || proc.pid === undefined || proc.pid === null) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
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
    proc.kill();
  } catch {
    // already dead
  }
}

/* ============================================================
   STREAM READING (preserves trailing newline like Python iteration)
   ============================================================ */

async function* readRawLines(stream) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  for await (const chunk of stream) {
    buf += decoder.write(chunk);
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      yield buf.slice(0, idx + 1);
      buf = buf.slice(idx + 1);
    }
  }
  buf += decoder.end();
  if (buf.length) yield buf;
}

/* ============================================================
   TRANSIENT 404 RETRY (Requested entity was not found)
   ============================================================ */

const DEFAULT_404_RETRY_DELAYS_MS = [1200, 2500];
const MAX_404_RETRY_DELAYS = 8;

/**
 * The agy backend occasionally fails a fresh/resumed turn with
 * `[CLI_ERROR] NOT_FOUND (code 404): Requested entity was not found.`
 * This is a transient backend state that usually clears on an immediate
 * retry. Requires all three signals (case-insensitive): NOT_FOUND, 404,
 * and "requested entity was not found".
 */
function isTransientEntityNotFound(text) {
  const t = stripAnsi(String(text ?? '')).toLowerCase();
  return (
    t.includes('404') &&
    t.includes('requested entity was not found') &&
    /not[\s_-]*found/.test(t)
  );
}

/**
 * Backoff delays (ms) for transient 404 retries. Dependency injection for
 * tests: `cmd.retry404DelaysMs` (array or "a,b" string) wins, then env
 * `AGY_404_RETRY_DELAYS_MS`, then the defaults [1200, 2500]. The number of
 * automatic retries equals the number of delays.
 */
function get404RetryDelaysMs(cmd) {
  let raw = null;
  if (isPlainObject(cmd) && (Array.isArray(cmd.retry404DelaysMs) || typeof cmd.retry404DelaysMs === 'string')) {
    raw = cmd.retry404DelaysMs;
  }
  if (raw === null && typeof process.env.AGY_404_RETRY_DELAYS_MS === 'string') {
    raw = process.env.AGY_404_RETRY_DELAYS_MS;
  }
  const parsed = Array.isArray(raw)
    ? raw.map((v) => toInt(v, -1))
    : String(raw ?? '')
        .split(',')
        .map((s) => toInt(s.trim(), -1));
  const valid = parsed.filter((v) => v >= 0);
  if (valid.length) return valid.slice(0, MAX_404_RETRY_DELAYS);
  return DEFAULT_404_RETRY_DELAYS_MS;
}

/** Sleep that resolves `false` as soon as isCancelled() turns true. */
async function sleepWithCancel(ms, isCancelled) {
  if (ms <= 0) return !isCancelled();
  const deadline = Date.now() + ms;
  for (;;) {
    if (isCancelled()) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return true;
    await sleep(Math.min(25, remaining));
  }
}

/* ============================================================
   CLI TURN RUNNER
   ============================================================ */

// Default auto-compaction ceiling injected into every `agy` subprocess. Without
// it a long-running Commander conversation drifts to 250K-774K tokens before
// the CLI compacts, burning through the weekly quota. `agy` accepts a raw token
// count (700000), a K/M shorthand (120K, 0.5M) or a percentage (80%).
const DEFAULT_AUTO_COMPACT_OVERRIDE = '120K';

/**
 * Resolve the AGY_CLI_AUTO_COMPACT_OVERRIDE value handed to `agy`. Precedence:
 *   provider.autoCompactOverride > provider.autoCompactTokens
 *   > inherited process.env value > 120K default.
 * Blank / whitespace-only override values are ignored at every level.
 */
function resolveAutoCompactOverride(providerOverride, providerTokens) {
  const fromProvider = String(providerOverride ?? '').trim();
  if (fromProvider) return fromProvider;
  const fromTokens = formatAutoCompactTokens(providerTokens);
  if (fromTokens) return fromTokens;
  const fromEnv = String(process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? '').trim();
  if (fromEnv) return fromEnv;
  return DEFAULT_AUTO_COMPACT_OVERRIDE;
}

/**
 * Convert a numeric `provider.autoCompactTokens` into the K-shorthand `agy`
 * understands (e.g. 200000 -> `200K`). Non-finite / non-positive / non-numeric
 * input yields null so the caller falls back to env or the default.
 */
function formatAutoCompactTokens(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  return `${Math.max(1, Math.floor(tokens / 1000))}K`;
}

// Unified reasoning-effort enum passed through to `agy --effort`.
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max', 'none', 'xhigh']);

/**
 * Resolve `cmd.reasoningEffort` into an `--effort` CLI value.
 * Returns null (omit the flag) for missing/null/''/'auto' and for any
 * unknown value, so the CLI never sees an invalid argument.
 */
function resolveEffortArg(raw) {
  const effort = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!effort || effort === 'auto') return null;
  return VALID_EFFORTS.has(effort) ? effort : null;
}

// Models may already carry a built-in reasoning-effort suffix (e.g.
// `claude-sonnet-5-5-medium`, `gemini-neon-high`, `Gemini Neon (High)`).
// Passing `--effort` alongside such a model makes agy abort with a conflict
// error, so callers must omit the flag once a suffix is present.
const BUILT_IN_EFFORT_SUFFIX_RE = /(?:[-_](?:low|medium|high|xhigh|max)|\((?:low|medium|high|xhigh|max)\))$/i;

/** True when `model` already encodes a reasoning-effort tier in its name. */
export function hasBuiltInEffortSuffix(model) {
  const value = typeof model === 'string' ? model.trim() : '';
  return BUILT_IN_EFFORT_SUFFIX_RE.test(value);
}

async function runTurnCli(cmd) {
  const sessionId = cmd.sessionId;
  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const binary = findAgyBinary(provider.cliPath);

  if (!binary || !fs.existsSync(binary)) {
    emit({
      type: 'error',
      sessionId,
      code: 'CLI_NOT_FOUND',
      message: '未检测到本机 agy CLI。请先安装 Antigravity CLI 并执行 agy 完成登录，或在设置页填写 agy.exe 路径。',
    });
    return;
  }

  // Terminate any superseded in-flight agy process for this session.
  terminateExistingTask(sessionId);
  turnSeq += 1;
  const turnToken = turnSeq;

  let promptText = String(cmd.prompt || '');
  const systemAppend = String(cmd.systemAppend || '').trim();
  const mcpServers = isPlainObject(cmd.mcpServers) ? cmd.mcpServers : null;
  const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : null;

  const [overlayDir, settingsPath, stagedImages] = stageSessionOverlay(
    sessionId,
    mcpServers,
    systemAppend,
    attachments,
  );

  if (stagedImages.length) {
    const imgLines = stagedImages.map((p) => `- ${p}`).join('\n');
    const userPart = promptText.trim() || '请查看以上附带的图片并分析。';
    promptText =
      `[用户附带了 ${stagedImages.length} 张图片，请先使用 view_file 查看以下图片文件后再回答：\n` +
      `${imgLines}\n]\n\n${userPart}`;
  }

  const args = ['-p', promptText, '--output-format', 'stream-json'];

  if (overlayDir) args.push('--add-dir', overlayDir);
  if (settingsPath) args.push('--settings', settingsPath);

  let model = String(cmd.model || '').trim();
  if (model.endsWith('[1m]')) model = model.slice(0, -4);
  if (model) args.push('--model', model);

  const effort = resolveEffortArg(cmd.reasoningEffort);
  // A model whose name already carries an effort suffix conflicts with --effort.
  if (effort && !hasBuiltInEffortSuffix(model) && !hasBuiltInEffortSuffix(String(cmd.model || '').trim())) {
    args.push('--effort', effort);
  }

  const perm = String(cmd.permissionLevel || 'workspace-auto');
  if (perm === 'full-auto') args.push('--dangerously-skip-permissions');
  else if (perm === 'read-only') args.push('--mode', 'plan');
  else args.push('--mode', 'accept-edits');

  const providerSessionId = cmd.providerSessionId;
  if (providerSessionId) args.push('--conversation', String(providerSessionId));

  const cwd = String(cmd.cwd || process.cwd());
  const env = buildCliEnv();

  // cwd 不存在时 Windows 的 spawn 会报 `ENOENT` 且把 exe 路径写进消息，极易被误判为
  // “找不到 agy”。这里显式拦截，给出真正的原因。
  if (!fs.existsSync(cwd)) {
    emit({
      type: 'error',
      sessionId,
      code: 'CWD_NOT_FOUND',
      message: `工作目录不存在，无法启动 agy：${cwd}。请检查该会话的工作区/仓库路径是否已被删除或移动。`,
    });
    return;
  }

  // Cap the CLI auto-compaction ceiling (120K unless overridden) so long
  // Commander sessions compact before their context balloons past 250K.
  env.AGY_CLI_AUTO_COMPACT_OVERRIDE = resolveAutoCompactOverride(
    provider.autoCompactOverride,
    provider.autoCompactTokens,
  );
  const retryDelays = get404RetryDelaysMs(cmd);
  let retriesDone = 0;
  let capturedConvId = providerSessionId ? String(providerSessionId) : null;
  let lastStepContextTokens = null;
  let compactedBySignal = false;

  // `step_update.usage` is the context size of THIS single request (e.g. 95k,
  // 102k), not a running total; return it as-is. A context window drop across
  // steps/turns is normal output (the latest single-step window is reported);
  // the CLI emits no compaction boundary event, so none is fabricated here.
  function recordStepContext(stepTokens, stepComplete = true) {
    if (stepTokens === null || stepTokens === undefined) return;
    if (!stepComplete) return;
    if (!(stepTokens > 0) || stepTokens > MAX_SANE_CONTEXT_TOKENS) return;
    lastStepContextTokens = stepTokens;
  }

  // One spawn/stream cycle of the CLI. Returns:
  //   { kind: 'completed' }    - turn_completed emitted
  //   { kind: 'fatal' }        - error emitted, do not retry
  //   { kind: 'stopped' }      - turn superseded/cancelled, stay silent
  //   { kind: 'transient404', primaryMsg, defaultCode, snapshot } - retryable
  async function attemptTurn() {
    let outcome;
    try {
      outcome = await attemptTurnInner();
    } finally {
      const cur = activeTasks.get(sessionId);
      // Keep the turn registered across a transient-404 backoff so `cancel`
      // (or a superseding turn) stays observable while waiting to retry.
      if (cur !== undefined && cur.token === turnToken && outcome?.kind !== 'transient404') {
        activeTasks.delete(sessionId);
      }
    }
    return outcome;
  }

  async function attemptTurnInner() {
    lastStepContextTokens = null;
    compactedBySignal = false;
    let fullText = '';
    // Result usage is the cumulative conversation snapshot; keep step_update
    // samples in separate accumulators so the two scales can never mix.
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let reasoningTokens = 0;
    let sawResultUsage = false;
    let sawResultReasoningTokens = false;
    let sawResultCacheCreationTokens = false;
    let stepInputTokens = 0;
    let stepOutputTokens = 0;
    let stepCacheReadTokens = 0;
    let stepCacheCreationTokens = 0;
    let stepReasoningTokens = 0;
    const seenToolCalls = new Map(); // callId -> display tool
    const seenToolResults = new Set();
    const deniedActions = [];
    const stderrLines = [];
    // Safety gate for transient-404 retries: once any text delta or tool
    // side effect has already been streamed to the control plane this turn,
    // re-running the CLI could duplicate those side effects, so retries are
    // forbidden from that point on.
    let sideEffectsEmitted = false;

    // Resumed-conversation cold start: after an adapter restart there is no
    // in-memory baseline, but `agy`'s transcript may already exist on disk.
    // Capture its cumulative total BEFORE spawning the CLI so the post-turn
    // diff still reports this turn's real increment instead of 0.
    if (capturedConvId && !lastConversationUsage.has(capturedConvId)) {
      const transcriptBaseline = readTranscriptUsage(capturedConvId, cmd, provider);
      if (transcriptBaseline) {
        lastConversationUsage.set(capturedConvId, transcriptBaseline);
      }
    }

    let proc;
    try {
      proc = spawnCli(binary, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (exc) {
      if (isCurrentTurn(sessionId, turnToken)) {
        emit({ type: 'error', sessionId, code: 'CLI_EXCEPTION', message: errMessage(exc) });
      }
      return { kind: 'stopped' };
    }
  
    activeTasks.set(sessionId, { token: turnToken, proc });
  
    let spawnError = null;
    const exited = new Promise((resolve) => {
      let done = false;
      const finish = (code) => {
        if (!done) {
          done = true;
          resolve(code);
        }
      };
      proc.once('close', (code) => finish(code));
      proc.on('error', (err) => {
        spawnError = err;
        finish(-1);
      });
    });
  
    function appendStderr(lineText) {
      stderrLines.push(lineText);
      if (stderrLines.length > 60) stderrLines.shift();
    }
  
    const stderrDone = (async () => {
      try {
        for await (const rawLine of readRawLines(proc.stderr)) {
          appendStderr(rawLine);
          process.stderr.write(`[agy-cli] ${rawLine}`);
        }
      } catch {
        // ignore stderr drain failures
      }
    })();
  
    async function waitExit(timeoutMs) {
      if (!timeoutMs) return exited;
      return Promise.race([exited, sleep(timeoutMs).then(() => TIMEOUT)]);
    }
  
    /** Wait for the CLI to die (killing it if needed) before a respawn. */
    async function ensureSettledForRetry() {
      const waited = await waitExit(5000);
      if (waited === TIMEOUT) {
        killProcessTree(proc);
        await waitExit(2000);
      }
      await Promise.race([stderrDone, sleep(2000)]);
    }
  
    async function finishAndEmitError(primaryMsg, defaultCode = 'CLI_ERROR') {
      await ensureSettledForRetry();
      if (!isCurrentTurn(sessionId, turnToken)) return;
      const snapshot = stderrLines.join('');
      const [errCode, errMsg] = formatCliError(primaryMsg, snapshot, defaultCode);
      emit({ type: 'error', sessionId, code: errCode, message: errMsg });
    }
  
    function transient404Outcome(primaryMsg, defaultCode) {
      return { kind: 'transient404', primaryMsg, defaultCode, snapshot: stderrLines.join('') };
    }
  
    try {
      for await (const rawLine of readRawLines(proc.stdout)) {
        if (!isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
        const line = rawLine.trim();
        if (!line) continue;
  
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          // Ignore non-JSON CLI warnings (e.g. `warning: ...` or `jetski: ...`) on stdout.
          if (line.startsWith('warning:') || line.startsWith('jetski:')) {
            appendStderr(`${line}\n`);
            continue;
          }
          fullText += rawLine;
          sideEffectsEmitted = true;
          emit({ type: 'assistant_delta', sessionId, text: rawLine });
          continue;
        }
  
        if (!isPlainObject(ev)) continue;
  
        if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
          capturedConvId = ev.conversation_id;
        }
  
        const eventName = String(ev.event || ev.type || '');
        const compactEventName = /compact/i.test(eventName);
        const compactStatusOrMessage =
          /Context compaction triggered/i.test(String(ev.status || '')) ||
          /Context compaction triggered/i.test(String(ev.message || ''));
        if ((compactEventName || compactStatusOrMessage) && !compactedBySignal) {
          compactedBySignal = true;
          emit({
            type: 'compacted',
            sessionId,
            providerSessionId: capturedConvId ?? null,
            trigger: 'auto',
            preTokens: null,
            postTokens: null,
          });
        }
  
        // 1. agy 1.5.x step_update events
        if (eventName === 'step_update' && isPlainObject(ev.step_update)) {
          const su = ev.step_update;
          if (typeof su.conversation_id === 'string' && su.conversation_id) {
            capturedConvId = su.conversation_id;
          }
  
          const stepType = String(su.step_type || '');
          const state = String(su.state || '');
          const stepIdx = su.step_index === null || su.step_index === undefined ? '' : String(su.step_index);
  
          const textDelta = su.text_delta;
          if (stepType === 'agent_response' && typeof textDelta === 'string' && textDelta) {
            fullText += textDelta;
            sideEffectsEmitted = true;
            emit({ type: 'assistant_delta', sessionId, text: textDelta });
          }
  
          if (isPlainObject(su.usage)) {
            const u = su.usage;
            // Read THIS step's usage only: never carry a previous step's
            // residual fields forward, and never subtract from it.
            stepInputTokens = toInt(u.input_tokens, 0);
            stepOutputTokens = toInt(u.output_tokens, 0);
            stepCacheReadTokens = toInt(u.cache_read_tokens, 0);
            stepCacheCreationTokens = pickUsageToken(u, CACHE_CREATION_USAGE_KEYS) ?? 0;
            stepReasoningTokens = pickUsageToken(u, REASONING_USAGE_KEYS) ?? 0;
            recordStepContext(
              stepInputTokens + stepCacheReadTokens,
              !state || state === 'DONE',
            );
          }
  
          // Real tool calls ONLY (ignore user_input, system_message, thinking, agent_response).
          const rawToolName = String(su.tool_name || '');
          const isToolStep =
            stepType === 'tool' ||
            (Boolean(rawToolName) &&
              !['user_input', 'agent_response', 'system_message', 'thinking', 'thought'].includes(stepType));
          if (isToolStep) {
            const callId = `agy_step_${stepIdx}`;
            const toolInfo = isPlainObject(su.tool_info) ? su.tool_info : {};
            const [displayTool, displayInput] = formatToolCall(rawToolName || stepType, toolInfo);
  
            if (!seenToolCalls.has(callId)) {
              seenToolCalls.set(callId, displayTool);
              sideEffectsEmitted = true;
              emit({
                type: 'tool_call',
                sessionId,
                callId,
                tool: displayTool,
                input: displayInput,
              });
            }
  
            if (['DONE', 'ERROR', 'FAILED'].includes(state) && !seenToolResults.has(callId)) {
              seenToolResults.add(callId);
              const [outStr, hasErr] = extractToolOutput(toolInfo);
              sideEffectsEmitted = true;
              emit({
                type: 'tool_result',
                sessionId,
                callId,
                output: outStr,
                isError: state === 'ERROR' || state === 'FAILED' || hasErr,
              });
            }
          }
          continue;
        }
  
        // 2. agy 1.5.x final result event
        if (eventName === 'result' && isPlainObject(ev.result)) {
          const res = ev.result;
          if (typeof res.conversation_id === 'string' && res.conversation_id) {
            capturedConvId = res.conversation_id;
          }
          if (isPlainObject(res.usage)) {
            const u = res.usage;
            inputTokens = pyTruthy(u.input_tokens) ? toInt(u.input_tokens, inputTokens) : inputTokens;
            outputTokens = pyTruthy(u.output_tokens) ? toInt(u.output_tokens, outputTokens) : outputTokens;
            cacheReadTokens = pyTruthy(u.cache_read_tokens) ? toInt(u.cache_read_tokens, cacheReadTokens) : cacheReadTokens;
            const cacheCreation = pickUsageToken(u, CACHE_CREATION_USAGE_KEYS);
            if (cacheCreation !== undefined) {
              cacheCreationTokens = cacheCreation;
              sawResultCacheCreationTokens = true;
            }
            const reasoning = pickUsageToken(u, REASONING_USAGE_KEYS);
            if (reasoning !== undefined) {
              reasoningTokens = reasoning;
              sawResultReasoningTokens = true;
            }
            sawResultUsage = true;
            // NOTE: res.usage is a cumulative conversation total. It is used
            // only for billing deltas, never as a last-request context window.
          }
          if (Array.isArray(res.denied_actions)) {
            for (const act of res.denied_actions) {
              if (isPlainObject(act)) {
                const name = String(act.display_name || act.action || '');
                if (name && !deniedActions.includes(name)) deniedActions.push(name);
              }
            }
          }
          const respText = res.response;
          if (typeof respText === 'string' && respText && !fullText.trim()) {
            fullText = respText;
            sideEffectsEmitted = true;
            emit({ type: 'assistant_delta', sessionId, text: respText });
          }
          const status = String(res.status || 'SUCCESS').toUpperCase();
          if (!['SUCCESS', 'OK', ''].includes(status)) {
            const errMsg = String(res.error || res.response || `agy status: ${res.status}`);
            if (!sideEffectsEmitted && isTransientEntityNotFound(errMsg)) {
              await ensureSettledForRetry();
              if (!isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
              return transient404Outcome(errMsg, 'CLI_ERROR');
            }
            await finishAndEmitError(errMsg, 'CLI_ERROR');
            return { kind: 'fatal' };
          }
          continue;
        }
  
        if (eventName === 'error') {
          const errMsg = String(ev.message || ev.error || line);
          if (!sideEffectsEmitted && isTransientEntityNotFound(errMsg)) {
            await ensureSettledForRetry();
            if (!isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
            return transient404Outcome(errMsg, 'CLI_ERROR');
          }
          await finishAndEmitError(errMsg, 'CLI_ERROR');
          return { kind: 'fatal' };
        }
      }
  
      const rc = await exited;
      await Promise.race([stderrDone, sleep(2000)]);
  
      if (spawnError) throw spawnError;
      if (!isCurrentTurn(sessionId, turnToken)) return { kind: 'stopped' };
  
      if (rc !== 0) {
        const snapshot = stderrLines.join('');
        if (!sideEffectsEmitted && isTransientEntityNotFound(snapshot)) {
          return transient404Outcome(snapshot.trim() ? '' : `agy 进程退出码 ${rc}`, 'CLI_EXIT_ERROR');
        }
        const [errCode, errMsg] = formatCliError(
          snapshot.trim() ? '' : `agy 进程退出码 ${rc}`,
          snapshot,
          'CLI_EXIT_ERROR',
        );
        emit({ type: 'error', sessionId, code: errCode, message: errMsg });
        return { kind: 'fatal' };
      }
  
      let finalText = fullText.trim();
      if (!finalText && deniedActions.length) {
        const actionsStr = deniedActions.join(', ');
        finalText =
          '本轮操作被 Antigravity 非交互权限策略拦截（需要权限：`' +
          actionsStr +
          '`）。如需允许执行终端命令或写入操作，请在底部将权限切换为「全局权限: 全自动」后重试。';
      }
  
      const summary =
        splitLines(finalText)
          .map((l) => l.trim())
          .find((l) => l) || '本轮任务已执行完成。';
      // Re-read the post-turn transcript (only when it exists) as a fallback
      // cumulative source and to pick up reasoning/cache-creation buckets that
      // may only appear in the persisted transcript.
      let transcriptPostUsage = null;
      let transcriptPostHasMainUsage = false;
      if (capturedConvId) {
        transcriptPostUsage = readTranscriptUsage(capturedConvId, cmd, provider);
      }
      if (transcriptPostUsage) {
        transcriptPostHasMainUsage =
          transcriptPostUsage.inputTokens > 0 ||
          transcriptPostUsage.outputTokens > 0 ||
          transcriptPostUsage.cacheReadTokens > 0;
        const resultHasMainUsage = inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0;
        if (!sawResultUsage || (!resultHasMainUsage && transcriptPostHasMainUsage)) {
          if (
            transcriptPostHasMainUsage ||
            transcriptPostUsage.cacheCreationTokens > 0 ||
            transcriptPostUsage.reasoningTokens > 0
          ) {
            inputTokens = transcriptPostUsage.inputTokens;
            outputTokens = transcriptPostUsage.outputTokens;
            cacheReadTokens = transcriptPostUsage.cacheReadTokens;
            sawResultUsage = true;
          }
        }
        if (!sawResultReasoningTokens && transcriptPostUsage.reasoningTokens > 0) {
          reasoningTokens = transcriptPostUsage.reasoningTokens;
          sawResultReasoningTokens = true;
        }
        if (!sawResultCacheCreationTokens && transcriptPostUsage.cacheCreationTokens > 0) {
          cacheCreationTokens = transcriptPostUsage.cacheCreationTokens;
          sawResultCacheCreationTokens = true;
        }
      }
      // Fall back to step-level usage only when the CLI emitted no result
      // usage snapshot and no transcript snapshot either.
      if (
        !sawResultUsage &&
        !transcriptPostHasMainUsage &&
        (stepInputTokens > 0 ||
          stepOutputTokens > 0 ||
          stepCacheReadTokens > 0 ||
          stepCacheCreationTokens > 0 ||
          stepReasoningTokens > 0)
      ) {
        inputTokens = stepInputTokens;
        outputTokens = stepOutputTokens;
        cacheReadTokens = stepCacheReadTokens;
      }
      if (!sawResultReasoningTokens && stepReasoningTokens > 0) {
        reasoningTokens = stepReasoningTokens;
        sawResultReasoningTokens = true;
      }
      if (!sawResultCacheCreationTokens && stepCacheCreationTokens > 0) {
        cacheCreationTokens = stepCacheCreationTokens;
        sawResultCacheCreationTokens = true;
      }
      const prevUsageSnapshot = capturedConvId ? lastConversationUsage.get(capturedConvId) : undefined;
      const resumedWithoutBaseline = Boolean(
        !prevUsageSnapshot && providerSessionId && String(providerSessionId) === String(capturedConvId),
      );
      const hasUsage =
        inputTokens > 0 ||
        outputTokens > 0 ||
        cacheReadTokens > 0 ||
        cacheCreationTokens > 0 ||
        reasoningTokens > 0;
      const usageSnapshot = {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        reasoningTokens,
      };
      let usage = {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        costUsd: null,
        inputIncludesCache: false,
      };
      if (capturedConvId && hasUsage) {
        if (prevUsageSnapshot) {
          const deltaCacheCreation = Math.max(
            0,
            cacheCreationTokens - (prevUsageSnapshot.cacheCreationTokens ?? 0),
          );
          const deltaReasoning = Math.max(0, reasoningTokens - (prevUsageSnapshot.reasoningTokens ?? 0));
          usage = {
            inputTokens: Math.max(0, inputTokens - (prevUsageSnapshot.inputTokens ?? 0)),
            outputTokens: Math.max(0, outputTokens - (prevUsageSnapshot.outputTokens ?? 0)),
            cacheReadTokens: Math.max(0, cacheReadTokens - (prevUsageSnapshot.cacheReadTokens ?? 0)),
            ...(deltaCacheCreation > 0 ? { cacheCreationTokens: deltaCacheCreation } : {}),
            ...(deltaReasoning > 0 ? { reasoningTokens: deltaReasoning } : {}),
            costUsd: null,
            inputIncludesCache: false,
          };
        } else if (resumedWithoutBaseline) {
          // Adapter restarted mid-conversation with no transcript baseline:
          // the snapshot already includes earlier turns the server recorded,
          // so don't re-report it.
          usage = {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            costUsd: null,
            inputIncludesCache: false,
          };
        }
        lastConversationUsage.set(capturedConvId, usageSnapshot);
      }
      emit({
        type: 'turn_completed',
        sessionId,
        providerSessionId: capturedConvId,
        text: finalText || summary,
        summary: summary.slice(0, 160),
        usage,
        ...(lastStepContextTokens === null
          ? {}
          : { contextTokens: lastStepContextTokens, contextTokensScope: 'last-request' }),
      });
      return { kind: 'completed' };
    } catch (exc) {
      if (isCurrentTurn(sessionId, turnToken)) {
        emit({ type: 'error', sessionId, code: 'CLI_EXCEPTION', message: errMessage(exc) });
      }
      return { kind: 'stopped' };
    }
  }

  // Transient-404 retry driver: silently re-run the CLI up to
  // retryDelays.length times with backoff. The control plane sees nothing
  // until retries are exhausted (a fresh 404 before any streamed output is
  // invisible to the user, so a quiet retry beats a red error flash).
  try {
    for (;;) {
      const outcome = await attemptTurn();
      if (outcome.kind !== 'transient404') return;
      if (retriesDone >= retryDelays.length) {
        if (!isCurrentTurn(sessionId, turnToken)) return;
        const [errCode, baseMsg] = formatCliError(outcome.primaryMsg, outcome.snapshot, outcome.defaultCode);
        const resumeNote = providerSessionId ? '（resume 会话）' : '';
        const note = `[瞬时 404 已自动重试 ${retriesDone} 次仍未恢复${resumeNote}]`;
        emit({ type: 'error', sessionId, code: errCode, message: `${baseMsg}\n${note}` });
        return;
      }
      const delayMs = retryDelays[retriesDone];
      retriesDone += 1;
      // Backoff stays quiet for the control plane; leave a stderr trace only.
      process.stderr.write(
        `[agy-cli] transient 404 (requested entity was not found); auto-retry ${retriesDone}/${retryDelays.length} in ${delayMs}ms\n`,
      );
      const finished = await sleepWithCancel(delayMs, () => !isCurrentTurn(sessionId, turnToken));
      if (!finished) return; // cancelled / preempted during backoff
    }
  } finally {
    const cur = activeTasks.get(sessionId);
    if (cur !== undefined && cur.token === turnToken) activeTasks.delete(sessionId);
  }
}

/* ============================================================
   SDK TURN RUNNER (Python SDK unavailable in Node runtime)
   ============================================================ */

async function runTurnSdk(cmd) {
  const sessionId = cmd.sessionId;
  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const apiKey = String(provider.apiKey || '').trim();

  if (!apiKey) {
    emit({
      type: 'error',
      sessionId,
      code: 'CONFIG_REQUIRED',
      message: '尚未配置 Gemini API Key。请在「设置 → Antigravity」填写独立 API Key，或切换为「本机 CLI」模式使用 agy。',
    });
    return;
  }

  emit({
    type: 'error',
    sessionId,
    code: 'SDK_NOT_INSTALLED',
    message: 'Node 运行时已不再内置 google-antigravity Python SDK，请切换为「本机 CLI」模式复用本机 agy 登录态。',
  });
}

/* ============================================================
   CLI COMPACTION
   ============================================================ */

function runCapture(binary, args, opts) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCli(binary, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (exc) {
      resolve({ error: exc, timedOut: false });
      return;
    }

    const decOut = new StringDecoder('utf8');
    const decErr = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let spawnError = null;

    child.stdout.on('data', (chunk) => {
      stdout += decOut.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += decErr.write(chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, opts.timeoutMs);

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += decOut.end();
      stderr += decErr.end();
      resolve({ code, stdout, stderr, timedOut, error: spawnError });
    };

    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('close', (code) => finish(code));
  });
}

async function runCompactCli(cmd) {
  const sessionId = String(cmd.sessionId || '');
  const reqId = String(cmd.reqId || '');
  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const convId = String(cmd.providerSessionId || '').trim();
  const binary = findAgyBinary(provider.cliPath);

  const fail = (code, message) => emit({ type: 'error', sessionId, reqId, code, message });

  if (!binary || !fs.existsSync(binary)) {
    fail('CLI_NOT_FOUND', '未检测到本机 agy CLI，无法执行原生压缩。');
    return;
  }
  if (!convId) {
    fail('NO_PROVIDER_SESSION', '会话尚无可用对话记录，无法压缩。');
    return;
  }

  const args = ['-p', '/compact', '--output-format', 'stream-json', '--conversation', convId];
  let model = String(cmd.model || '').trim();
  if (model.endsWith('[1m]')) model = model.slice(0, -4);
  if (model) args.push('--model', model);

  const cwd = String(cmd.cwd || process.cwd());
  const env = buildCliEnv();

  if (!fs.existsSync(cwd)) {
    fail('CWD_NOT_FOUND', `工作目录不存在，无法启动 agy：${cwd}。请检查该会话的工作区/仓库路径是否已被删除或移动。`);
    return;
  }

  const res = await runCapture(binary, args, { cwd, env, timeoutMs: 600_000 });
  if (res.timedOut) {
    fail('COMPACT_TIMEOUT', 'agy 原生压缩超时（600 秒无响应）。');
    return;
  }
  if (res.error) {
    fail('COMPACT_EXCEPTION', `无法执行 agy 压缩：${errMessage(res.error)}`);
    return;
  }

  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  let capturedConv = convId;
  let sawResult = false;
  let resultError = null;

  for (const rawLine of splitLines(stdout)) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(ev)) continue;
    if (typeof ev.conversation_id === 'string' && ev.conversation_id) capturedConv = ev.conversation_id;
    const eventName = String(ev.event || ev.type || '');
    if (eventName === 'step_update' && isPlainObject(ev.step_update)) {
      const su = ev.step_update;
      if (typeof su.conversation_id === 'string' && su.conversation_id) capturedConv = su.conversation_id;
    }
    if (eventName === 'result' && isPlainObject(ev.result)) {
      sawResult = true;
      const r = ev.result;
      if (typeof r.conversation_id === 'string' && r.conversation_id) capturedConv = r.conversation_id;
      const status = String(r.status || 'SUCCESS').toUpperCase();
      if (!['SUCCESS', 'OK', ''].includes(status)) {
        resultError = String(r.error || r.response || `agy status: ${status}`);
      }
    }
    if (eventName === 'error') resultError = String(ev.message || ev.error || line);
  }

  const rc = res.code === null || res.code === undefined ? -1 : res.code;
  if (resultError) {
    const [code, msg] = formatCliError(resultError, stderr, 'COMPACT_ERROR');
    fail(code, msg);
    return;
  }
  if (rc !== 0) {
    const [code, msg] = formatCliError(stderr.trim() ? '' : `agy 进程退出码 ${rc}`, stderr, 'COMPACT_ERROR');
    fail(code, msg);
    return;
  }
  if (!sawResult) {
    fail('COMPACT_NOT_CONFIRMED', 'agy 未返回可确认的压缩结果，已放弃标记为已压缩。');
    return;
  }

  emit({
    type: 'compacted',
    sessionId,
    reqId,
    providerSessionId: capturedConv,
    trigger: 'manual',
    preTokens: null,
    postTokens: null,
  });
}

function handleCompactSession(cmd) {
  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const mode = provider.mode || 'sdk';
  if (mode !== 'cli') {
    emit({
      type: 'error',
      sessionId: cmd.sessionId,
      reqId: cmd.reqId,
      code: 'COMPACT_UNSUPPORTED',
      message: 'Antigravity Python SDK 未暴露原生会话压缩接口，请切换到本机 agy CLI 后再压缩。',
    });
    return;
  }
  runCompactCli(cmd).catch(() => {
    // runCompactCli handles its own errors
  });
}

/* ============================================================
   COMMAND DISPATCH
   ============================================================ */

function handleRunTurn(cmd) {
  const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
  const mode = provider.mode || 'sdk';
  if (mode === 'cli') {
    runTurnCli(cmd).catch(() => {
      // runTurnCli handles its own errors
    });
  } else {
    runTurnSdk(cmd).catch(() => {
      // runTurnSdk handles its own errors
    });
  }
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
      emit({ type: 'error', code: 'INVALID_JSON', message: errMessage(exc) });
      return;
    }
    if (!isPlainObject(cmd)) return;

    const cmdType = cmd.type;
    if (cmdType === 'probe') {
      const provider = isPlainObject(cmd.provider) ? cmd.provider : {};
      const mode = provider.mode || 'sdk';
      const res = mode === 'cli' ? probeCli(provider.cliPath) : probeSdk();
      emit({
        type: 'probe_result',
        reqId: cmd.reqId ?? '',
        models: res.models,
        cliStatus: res.cliStatus,
        features: {
          resume: mode === 'cli',
          modelSwitchInSession: true,
          mcp: mode === 'cli',
        },
        version: (res.cliStatus && res.cliStatus.version) || '0.1.0',
      });
    } else if (cmdType === 'run_turn') {
      handleRunTurn(cmd);
    } else if (cmdType === 'compact_session') {
      handleCompactSession(cmd);
    } else if (cmdType === 'cancel') {
      const sid = cmd.sessionId;
      if (typeof sid === 'string') terminateExistingTask(sid);
    } else if (cmdType === 'shutdown') {
      for (const sid of [...activeTasks.keys()]) terminateExistingTask(sid);
      process.exit(0);
    }
    // approval_response: no-op.
  });
}

main();
