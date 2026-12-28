#!/usr/bin/env node
/**
 * file-inspector / Wave 1B —— 图文混排 PDF 页级图文画像 + 高清 PNG 渲染 CLI / 可导入库
 *
 * 对应 PyMuPDF 后端 render-pdf.py，本层负责跨平台（Windows / Linux / macOS）运行时调度：
 *   1. 优先 `uv run --with pymupdf python render-pdf.py ...`（隔离环境，不污染系统 Python）；
 *   2. 无 uv 或 uv 执行失败时回退到系统 Python（需已装 pymupdf）；
 *   3. 仍缺 pymupdf / 无任何 Python 运行时 → 输出结构化 JSON 错误
 *      { ok: false, error: 'PYTHON_PDF_RENDER_UNAVAILABLE', message, howToFix } 并退出非 0。
 *
 * 用法：
 *   node render-pdf.mjs profile <file.pdf> [--pages 1-50] [--query 关键词]
 *   node render-pdf.mjs render  <file.pdf> --pages <range> --out-dir <dir>
 *                               [--dpi 180] [--crop x0,y0,x1,y1] [--max-pages 8]
 *
 * 库调用：
 *   import { profilePdf, renderPdf } from './render-pdf.mjs';
 *   const profile = await profilePdf(filePath, { pages: '1-20', query: '营收' });
 *   const result  = await renderPdf(filePath, { pages: '2', outDir: '/tmp/pages', dpi: 180 });
 *
 * 成功返回后端原样的 { ok: true, ... } 对象；任何失败都返回 { ok: false, error: <CODE>, message, ... }，
 * 本模块从不抛异常，方便 Agent 直接读取 JSON 决策。
 */

import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { probePythonRuntime } from './sdk.mjs';

const PY_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'render-pdf.py');

export const DEFAULT_DPI = 180;
export const DEFAULT_MAX_PAGES = 8;
export const HARD_MAX_PAGES = 20;

export const PYTHON_PDF_RENDER_UNAVAILABLE = 'PYTHON_PDF_RENDER_UNAVAILABLE';

export const HOW_TO_FIX_PYTHON_BACKEND =
  '安装 uv（https://docs.astral.sh/uv/）后重试：uv 会自动在隔离环境中拉取 pymupdf，无需改动系统 Python；'
  + '或执行 `pip install pymupdf` 让系统 Python 具备渲染能力后重试。';

const EXEC_TIMEOUT_MS = 180_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DETAIL_CHARS = 600;

const HELP_TEXT = `Usage:
  node render-pdf.mjs profile <file.pdf> [--pages 1-50] [--query KEYWORD]
  node render-pdf.mjs render  <file.pdf> --pages <range> --out-dir <dir>
                              [--dpi 180] [--crop x0,y0,x1,y1] [--max-pages 8]

Page ranges are 1-based: "1", "1-5", "1,3,5-8", "5-", or "all".
--crop: if all 4 values are within [0,1] they are treated as normalized page
        ratios; otherwise they are PDF point coordinates (clamped to page box).
--max-pages: safety cap on rendered pages (default ${DEFAULT_MAX_PAGES}, hard max ${HARD_MAX_PAGES}).
Output: a single compact JSON line on stdout. Exit code 0 on ok:true, 1 otherwise.`;

/* -------------------------------------------------------------------------- */
/* 后端调度                                                                    */
/* -------------------------------------------------------------------------- */

function execFileAsync(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({ error: error ?? null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function truncateDetail(text) {
  const s = String(text ?? '').trim();
  if (s.length <= DETAIL_CHARS) return s;
  return `${s.slice(0, DETAIL_CHARS)}…`;
}

/**
 * 从后端 stdout 提取最后一行 JSON。uv 的安装/进度信息走 stderr，stdout 只应有后端的一行 JSON；
 * 取最后一行非空内容以容忍偶发的提示行。
 */
function parseBackendOutput(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed;
    } catch {
      // 继续向前找
    }
  }
  return null;
}

function unavailableError(detail) {
  return {
    ok: false,
    error: PYTHON_PDF_RENDER_UNAVAILABLE,
    message: '无法运行 PDF 渲染后端：需要 uv（推荐）或已安装 pymupdf 的系统 Python。',
    detail: detail ? truncateDetail(detail) : null,
    howToFix: HOW_TO_FIX_PYTHON_BACKEND,
  };
}

function looksLikeMissingPymupdf(detail) {
  return /No module named ['"]?(fitz|pymupdf)|install pymupdf|PYTHON_PDF_RENDER_UNAVAILABLE/i.test(detail)
    || /Failed to (download|fetch|resolve)|No solution found|pymupdf.*(not found|unavailable)/i.test(detail);
}

/**
 * 按 uv → 系统 Python 顺序执行 render-pdf.py，返回解析后的 JSON；任何失败都归约为结构化错误对象。
 * @param {string[]} backendArgs 传给 render-pdf.py 的参数
 * @param {object} [runtime] 可注入 probePythonRuntime() 结果（测试用）；默认现场探测
 */
export async function runPythonBackend(backendArgs, runtime = probePythonRuntime()) {
  const attempts = [];
  if (runtime?.hasUv) {
    attempts.push({
      label: 'uv',
      command: 'uv',
      args: ['run', '--with', 'pymupdf', 'python', PY_SCRIPT_PATH, ...backendArgs],
    });
  }
  if (runtime?.hasPython && runtime.pythonBin) {
    attempts.push({
      label: runtime.pythonBin,
      command: runtime.pythonBin,
      args: [PY_SCRIPT_PATH, ...backendArgs],
    });
  }
  if (attempts.length === 0) {
    return unavailableError(
      '未检测到 uv 或 Python 运行时（probePythonRuntime 结果：'
      + `${JSON.stringify(runtime ?? {})}）`,
    );
  }

  let lastDetail = '';
  let sawNonModuleFailure = false;
  for (const attempt of attempts) {
    const { error, stdout, stderr } = await execFileAsync(attempt.command, attempt.args, {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });

    // 后端自身输出的结构化 JSON（成功或业务错误）优先采纳。
    const parsed = parseBackendOutput(stdout);
    if (parsed) {
      if (!parsed.ok && parsed.error === PYTHON_PDF_RENDER_UNAVAILABLE && !parsed.howToFix) {
        return {
          ...parsed,
          howToFix: HOW_TO_FIX_PYTHON_BACKEND,
          detail: parsed.detail ?? truncateDetail(stderr || stdout),
        };
      }
      return parsed;
    }

    const detail = error
      ? (error.killed ? `${attempt.label}: 执行超时（>${EXEC_TIMEOUT_MS}ms）` : `${attempt.label}: ${stderr || error.message}`)
      : `${attempt.label}: 未输出可解析 JSON（exit=${error?.code ?? 0}）`;
    lastDetail = detail;

    // 可执行文件缺失/不可执行：继续尝试下一个候选运行时。
    if (error && ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue;

    if (!looksLikeMissingPymupdf(detail)) sawNonModuleFailure = true;
  }

  if (looksLikeMissingPymupdf(lastDetail)) return unavailableError(lastDetail);
  if (sawNonModuleFailure) {
    return {
      ok: false,
      error: 'PDF_BACKEND_FAILED',
      message: 'PDF 渲染后端执行失败，未返回可解析的结果。',
      detail: truncateDetail(lastDetail),
      howToFix: HOW_TO_FIX_PYTHON_BACKEND,
    };
  }
  return unavailableError(lastDetail || 'PDF 渲染后端不可用');
}

/* -------------------------------------------------------------------------- */
/* 可导入 API                                                                  */
/* -------------------------------------------------------------------------- */

function normalizeCrop(crop) {
  if (crop === undefined || crop === null || crop === '') return null;
  if (Array.isArray(crop)) {
    if (crop.length !== 4) {
      return { invalid: `--crop 需要 4 个数值，收到数组长度 ${crop.length}` };
    }
    return { value: crop.map((v) => String(v)).join(',') };
  }
  return { value: String(crop) };
}

/**
 * 扫描 PDF 页级图文画像。
 * @param {string} filePath PDF 路径
 * @param {{ pages?: string|number, query?: string }} [options]
 * @returns {Promise<object>} { ok: true, filePath, totalPages, scannedPages, summary, pages } 或 { ok: false, error, message, ... }
 */
export async function profilePdf(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: 'MISSING_FILE', message: 'profilePdf 需要指定 PDF 文件路径' };
  }
  const args = ['profile', path.resolve(filePath)];
  const { pages, query } = options ?? {};
  if (pages !== undefined && pages !== null && String(pages).trim() !== '') {
    args.push('--pages', String(pages).trim());
  }
  if (query !== undefined && query !== null && String(query) !== '') {
    args.push('--query', String(query));
  }
  return runPythonBackend(args);
}

/**
 * 将指定页渲染为高清 PNG。
 * @param {string} filePath PDF 路径
 * @param {{ pages: string|number, outDir: string, dpi?: number, crop?: string|number[], maxPages?: number }} options
 * @returns {Promise<object>} { ok: true, filePath, totalPages, dpi, outDir, crop, rendered: [...] } 或结构化错误
 */
export async function renderPdf(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: 'MISSING_FILE', message: 'renderPdf 需要指定 PDF 文件路径' };
  }
  const { pages, outDir, dpi, crop, maxPages } = options ?? {};
  if (pages === undefined || pages === null || String(pages).trim() === '') {
    return { ok: false, error: 'MISSING_PAGES', message: 'renderPdf 需要 pages（例如 "2" 或 "1-3"）' };
  }
  if (!outDir || typeof outDir !== 'string') {
    return { ok: false, error: 'MISSING_OUT_DIR', message: 'renderPdf 需要 outDir 输出目录' };
  }
  const normalizedCrop = normalizeCrop(crop);
  if (normalizedCrop?.invalid) {
    return { ok: false, error: 'INVALID_CROP', message: normalizedCrop.invalid };
  }

  const args = [
    'render',
    path.resolve(filePath),
    '--pages',
    String(pages).trim(),
    '--out-dir',
    path.resolve(outDir),
  ];
  if (dpi !== undefined && dpi !== null && String(dpi).trim() !== '') {
    args.push('--dpi', String(dpi).trim());
  }
  if (normalizedCrop) args.push('--crop', normalizedCrop.value);
  if (maxPages !== undefined && maxPages !== null && String(maxPages).trim() !== '') {
    args.push('--max-pages', String(maxPages).trim());
  }
  return runPythonBackend(args);
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

/** 解析 CLI 参数：位置参数 + `--flag value` / `--flag=value`。 */
export function parseArgv(argv) {
  const positional = [];
  const flags = {};
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--') {
      positional.push(...list.slice(i + 1).map(String));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = list[i + 1];
        if (next === undefined) {
          flags[key] = true;
        } else {
          flags[key] = String(next);
          i += 1;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('-') && arg.length > 1) {
      positional.push(arg);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/**
 * CLI 主入口，返回退出码（0 成功 / 1 失败）。
 * @param {string[]} argv 不含 node 与脚本路径
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void }} [io]
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s) => process.stderr.write(s));
  const emit = (payload) => stdout(`${JSON.stringify(payload)}\n`);

  try {
    const { positional, flags } = parseArgv(argv);
    if (flags.help || positional.length === 0) {
      stdout(`${HELP_TEXT}\n`);
      return flags.help ? 0 : 1;
    }
    const [command, filePath] = positional;
    if (!filePath) {
      emit({ ok: false, error: 'MISSING_FILE', message: `命令 ${command} 需要指定 PDF 文件路径` });
      return 1;
    }

    let payload;
    if (command === 'profile') {
      const unknown = Object.keys(flags).filter((k) => !['pages', 'query'].includes(k));
      if (unknown.length > 0 || positional.length > 2) {
        emit({
          ok: false,
          error: 'BAD_ARGS',
          message: `profile 不支持参数: ${[...unknown.map((k) => `--${k}`), ...positional.slice(2)].join(', ')}`,
        });
        return 1;
      }
      payload = await profilePdf(filePath, { pages: flags.pages, query: flags.query });
    } else if (command === 'render') {
      const unknown = Object.keys(flags).filter((k) => !['pages', 'out-dir', 'dpi', 'crop', 'max-pages'].includes(k));
      if (unknown.length > 0 || positional.length > 2) {
        emit({
          ok: false,
          error: 'BAD_ARGS',
          message: `render 不支持参数: ${[...unknown.map((k) => `--${k}`), ...positional.slice(2)].join(', ')}`,
        });
        return 1;
      }
      payload = await renderPdf(filePath, {
        pages: flags.pages,
        outDir: flags['out-dir'],
        dpi: flags.dpi,
        crop: flags.crop,
        maxPages: flags['max-pages'],
      });
    } else {
      emit({ ok: false, error: 'UNKNOWN_COMMAND', message: `未知命令 "${command}"，可用命令：profile / render` });
      return 1;
    }

    emit(payload);
    return payload?.ok ? 0 : 1;
  } catch (error) {
    const payload = { ok: false, error: 'INTERNAL_ERROR', message: error?.message ?? String(error) };
    emit(payload);
    stderr(`${payload.message}\n`);
    return 1;
  }
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
