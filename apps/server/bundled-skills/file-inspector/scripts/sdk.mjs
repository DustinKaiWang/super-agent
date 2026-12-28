#!/usr/bin/env node
/**
 * file-inspector —— 统一薄封装 SDK
 *
 * 供 Agent 编写一次性 Node 分析脚本时直接导入：
 *   import { summarize, read, search, inspectCad, probePythonRuntime } from '<scriptsDir>/sdk.mjs';
 *   import { loadCadDatabase, mapPaperPointToModel, computeNetArea } from '<scriptsDir>/sdk.mjs';
 *   import { renderCad, profilePdf, renderPdf } from '<scriptsDir>/sdk.mjs';
 *
 * 本文件只负责分类路由与参数整理，解析逻辑全部复用同目录既有脚本，避免重复造轮子。
 */

import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  parseDxfBuffer,
  cleanCadText,
  decodeDxfBuffer,
  computeBbox,
  finalizeModel,
} from './_dxf-parser.mjs';
import {
  ACAD_VERSION_MAGIC,
  describeAcadVersion,
  parseAcadVersionMagic,
  inspectDwgHeader,
  buildMergedAttribItems,
  loadCadDatabase as loadCadDatabaseFromInspector,
  run as runCad,
} from './inspect-dwg.mjs';
import {
  mapPaperPointToModel,
  computePolylineLoopArea,
  computeNetArea,
  extractPlainText,
} from './_cad-geometry.mjs';
import {
  crc32,
  readZipIndex,
  readZipEntryBuffer,
  readZipEntryText,
  decodeXmlEntities,
  stripXmlTags,
} from './_zip.mjs';
import {
  InspectError,
  summarizeFile,
  readSlice,
  searchFile,
  parseDocxBuffer,
  parseXlsxBuffer,
  parsePptxBuffer,
  detectEncodingHint,
} from './inspect-office.mjs';
import {
  inspectPdfSummary,
  readPdfPages,
  searchPdfText,
  extractTextFromContent,
} from './inspect-pdf.mjs';
// 只取 renderCad：render-cad.mjs 另有一个异步 probePythonRuntime，不能覆盖本模块的同步版本。
import { renderCad } from './render-cad.mjs';
import { profilePdf, renderPdf } from './render-pdf.mjs';

export { renderCad, profilePdf, renderPdf };

export {
  parseDxfBuffer, cleanCadText, decodeDxfBuffer, computeBbox, finalizeModel,
  ACAD_VERSION_MAGIC, describeAcadVersion, parseAcadVersionMagic, inspectDwgHeader, buildMergedAttribItems,
  mapPaperPointToModel, computePolylineLoopArea, computeNetArea, extractPlainText,
  crc32, readZipIndex, readZipEntryBuffer, readZipEntryText, decodeXmlEntities, stripXmlTags,
  InspectError, summarizeFile, readSlice, searchFile, parseDocxBuffer, parseXlsxBuffer, parsePptxBuffer,
  detectEncodingHint, inspectPdfSummary, readPdfPages, searchPdfText, extractTextFromContent,
};

const CAD_EXTENSIONS = new Set(['.dwg', '.dxf']);
const PDF_EXTENSIONS = new Set(['.pdf']);
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const TEXT_EXTENSIONS = new Set([
  '.csv', '.tsv', '.txt', '.md', '.json', '.log',
  '.err', '.out', '.ini', '.cfg', '.conf', '.yml', '.yaml', '.xml', '.toml', '.properties',
]);

export function detectFileCategory(filePath) {
  const ext = path.extname(String(filePath ?? '')).toLowerCase();
  if (CAD_EXTENSIONS.has(ext)) return 'cad';
  if (PDF_EXTENSIONS.has(ext)) return 'pdf';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'unknown';
}

function assertKnownCategory(filePath, category) {
  if (category !== 'unknown') return;
  const ext = path.extname(String(filePath ?? '')) || '(无扩展名)';
  throw new InspectError(
    `不支持的文件类型 "${ext}"；支持 .dwg/.dxf/.pdf/.docx/.xlsx/.pptx/.csv/.tsv/.txt/.md/.json/.log/.err/.out/.ini/.cfg/.conf/.yml/.yaml/.xml/.toml/.properties`,
    'E_UNSUPPORTED_FORMAT',
  );
}

function pushFlag(args, name, value) {
  if (value === undefined || value === null || value === false || value === '') return;
  if (value === true) {
    args.push(`--${name}`);
    return;
  }
  args.push(`--${name}`, String(value));
}

function normalizeBbox(bbox) {
  if (bbox === undefined || bbox === null) return undefined;
  if (!Array.isArray(bbox)) return String(bbox);
  if (bbox.length !== 4 || bbox.some((value) => !Number.isFinite(Number(value)))) {
    throw new TypeError('bbox 需为 "x1,y1,x2,y2" 字符串或 4 个数字的数组');
  }
  return bbox.map(Number).join(',');
}

function normalizeList(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return String(value);
  const parts = value.map((part) => String(part).trim()).filter(Boolean);
  return parts.length ? parts.join(',') : undefined;
}

function normalizePoint(point) {
  if (point === undefined || point === null) return undefined;
  if (Array.isArray(point)) {
    if (point.length < 2 || point.slice(0, 2).some((value) => !Number.isFinite(Number(value)))) {
      throw new TypeError('mapPoint 需为 "x,y" 字符串或 2 个数字的数组');
    }
    return `${Number(point[0])},${Number(point[1])}`;
  }
  return String(point);
}

function buildCadArgs(options = {}) {
  const args = [];
  pushFlag(args, 'layer', options.layer);
  pushFlag(args, 'block', options.block);
  pushFlag(args, 'query', options.query);
  pushFlag(args, 'queries', normalizeList(options.queries));
  pushFlag(args, 'offset', options.offset);
  pushFlag(args, 'limit', options.limit);
  pushFlag(args, 'bbox', normalizeBbox(options.bbox));
  pushFlag(args, 'type', options.type);
  pushFlag(args, 'types', normalizeList(options.types));
  pushFlag(args, 'unit', options.unit);
  pushFlag(args, 'map-point', normalizePoint(options.mapPoint));
  pushFlag(args, 'markers', options.markers);
  pushFlag(args, 'format', options.format);
  pushFlag(args, 'out', options.out);
  pushFlag(args, 'dry-run', options.dryRun);
  pushFlag(args, 'width', options.width);
  pushFlag(args, 'height', options.height);
  if (Array.isArray(options.rawArgs)) {
    for (const extra of options.rawArgs) args.push(String(extra));
  }
  return args;
}

/** 直接透传 CAD 的 summary / text / query / render（含 --dry-run），返回解析对象且不写 stdout。 */
export async function inspectCad(filePath, command, options = {}) {
  const opts = options ?? {};
  const deps = opts.cwd ? { cwd: opts.cwd } : {};
  return runCad([String(command ?? ''), String(filePath ?? ''), ...buildCadArgs(opts)], deps);
}

/**
 * 单次解码的 CAD 数据加载器（程序化入口，推荐给一次性脚本使用）。
 *
 * 直接复用 `inspect-dwg.mjs` 的 `loadCadDatabase`，返回：
 * `{ format, filePath, acadVersion, acadVersionName, layers, blocks,
 *    modelEntities, paperEntities, viewports, hatches, leaders, attribs, spaces, raw }`
 * 失败时返回结构化错误（`{ error, message, path }`）而**不抛错**。
 */
export async function loadCadDatabase(filePath, deps = {}) {
  return loadCadDatabaseFromInspector(filePath, deps ?? {});
}

/** 视口列表；传 `mapPoint`（"x,y" 或 [x, y]）时把图纸空间点投影回模型空间。 */
export async function cadViewports(filePath, options = {}) {
  return inspectCad(filePath, 'viewports', options ?? {});
}

/** 闭合多段线与 HATCH 边界环的净面积；支持 `unit` / `layer` / `bbox` / `types`。 */
export async function cadArea(filePath, options = {}) {
  return inspectCad(filePath, 'area', options ?? {});
}

/** 一次加载、按多个关键词分组命中：`queries` 可为数组或 "a,b,c"。 */
export async function cadBatchText(filePath, queries, options = {}) {
  const opts = { ...(options ?? {}) };
  const merged = normalizeList(queries);
  if (merged) opts.queries = merged;
  return inspectCad(filePath, 'text', opts);
}

/** 自动路由摘要：Office/文本 → summarizeFile，PDF → inspectPdfSummary，CAD → inspect-dwg summary。 */
export async function summarize(filePath, options = {}) {
  const category = detectFileCategory(filePath);
  assertKnownCategory(filePath, category);
  if (category === 'office' || category === 'text') return summarizeFile(filePath, options ?? {});
  if (category === 'pdf') return inspectPdfSummary(filePath);
  return inspectCad(filePath, 'summary', options ?? {});
}

function resolveCadReadCommand(options = {}) {
  const explicit = options.cadCommand ?? options.mode ?? options.command;
  if (explicit === 'query' || explicit === 'text') return explicit;
  if (options.bbox !== undefined || options.type !== undefined || options.types !== undefined) return 'query';
  return 'text';
}

/** 统一切片读取：Office/文本 → readSlice，PDF → readPdfPages，CAD → text/query。 */
export async function read(filePath, options = {}) {
  const opts = options ?? {};
  const category = detectFileCategory(filePath);
  assertKnownCategory(filePath, category);
  if (category === 'office' || category === 'text') return readSlice(filePath, opts);
  if (category === 'pdf') return readPdfPages(filePath, opts);
  return inspectCad(filePath, resolveCadReadCommand(opts), opts);
}

/** 统一关键词检索：Office/文本 → searchFile，PDF → searchPdfText，CAD → text --query。 */
export async function search(filePath, query, options = {}) {
  const needle = String(query ?? '');
  if (!needle) throw new InspectError('search 需要非空 query', 'E_MISSING_QUERY');
  const category = detectFileCategory(filePath);
  assertKnownCategory(filePath, category);
  const merged = { ...(options ?? {}), query: needle };
  if (category === 'office' || category === 'text') return searchFile(filePath, merged);
  if (category === 'pdf') return searchPdfText(filePath, merged);
  return inspectCad(filePath, 'text', merged);
}

const PROBE_TIMEOUT_MS = 2000;

function runVersionCommand(command) {
  try {
    const result = spawnSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    if (result.error || result.status !== 0) return null;
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    return output || null;
  } catch {
    return null;
  }
}

function extractVersion(output, kind) {
  if (!output) return null;
  const pattern = kind === 'uv'
    ? /\buv\s+(\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?)/i
    : /Python\s+(\d+(?:\.\d+)+)/i;
  const match = pattern.exec(output);
  return match ? match[1] : null;
}

/** 轻量探测本机 uv / python3 / python；永不抛错。 */
export function probePythonRuntime() {
  const uvVersion = extractVersion(runVersionCommand('uv'), 'uv');

  let pythonBin = null;
  let pythonVersion = null;
  for (const candidate of ['python3', 'python']) {
    const version = extractVersion(runVersionCommand(candidate), 'python');
    if (version) {
      pythonBin = candidate;
      pythonVersion = version;
      break;
    }
  }

  return {
    hasUv: uvVersion !== null,
    uvVersion,
    hasPython: pythonBin !== null,
    pythonBin,
    pythonVersion,
  };
}
