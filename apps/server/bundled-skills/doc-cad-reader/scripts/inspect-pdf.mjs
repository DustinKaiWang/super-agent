#!/usr/bin/env node
/**
 * doc-cad-reader / Wave 1C —— PDF 渐进切片 CLI + 可导入库
 *
 * 100% 纯 Node >= 22 ESM（仅内置模块，无 Python、无原生插件），面向 Agent 的
 * 「先摘要 → 再切片 → 后定位」三段式读取：
 *   summary <file>   紧凑 JSON 概览（页数/元数据/大纲/前页预览/扫描件启发式）
 *   read    <file>   按需切片读取，受 --max-chars 硬约束，严防整本 PDF 灌爆上下文
 *   search  <file>   关键词/正则全文定位，返回 page + index 锚点便于精准跳读
 *
 * 双层解析引擎（渐进增强）：
 *   Layer 1  pdfjs-dist（动态探测，成功则用真实排版信息：元数据/大纲/坐标聚合文本行）
 *   Layer 2  内置降级引擎（仅 node:fs / node:zlib）：%PDF- 校验、/Encrypt 检测、
 *            对象表扫描、FlateDecode 解压（单流上限 32MB）、Info 字典、大纲链、
 *            BT...ET 内 Tj/TJ/'/" 文本操作符提取
 * 输出 JSON 的 engine 字段标记为 "pdfjs" 或 "builtin-fallback"。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_MAX_CHARS = 12000;
export const DEFAULT_SEARCH_LIMIT = 30;
export const DEFAULT_CONTEXT_CHARS = 80;
/** 单个 PDF 流的解压体积硬上限，防止压缩炸弹打爆内存。 */
export const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

const MAX_OUTLINE_ITEMS = 80;
const SAMPLE_PAGE_COUNT = 2;
const SAMPLE_PAGE_CHARS = 300;
const SCANNED_PROBE_PAGES = 3;
/** 前 3 页平均可提取字符数低于该阈值 → 判定为疑似扫描版 PDF。 */
const SCANNED_CHAR_THRESHOLD = 40;
const MAX_SCAN_MATCHES = 5000;
const MAX_PAGE_TREE_DEPTH = 64;

export const BUILTIN_ENGINE_WARNING =
  '未检测到 pdfjs-dist，已降级到内置纯 Node 解析引擎：复杂字体/CID 编码文本可能提取不全，'
  + '扫描版 PDF（图片型文本）无法提取文字。建议安装 pdfjs-dist 后重试，或对扫描件先转图再走 OCR。';

/* -------------------------------------------------------------------------- */
/* 错误类型                                                                    */
/* -------------------------------------------------------------------------- */

export class InspectError extends Error {
  constructor(message, code = 'E_INSPECT') {
    super(message);
    this.name = 'InspectError';
    this.code = code;
  }
}

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                    */
/* -------------------------------------------------------------------------- */

export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function truncateText(text, max = SAMPLE_PAGE_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…(共${s.length}字)`;
}

function assertReadableFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new InspectError(`文件不存在或无法访问: ${filePath}`, 'E_FILE_NOT_FOUND');
  }
  if (!stat.isFile()) {
    throw new InspectError(`目标不是普通文件: ${filePath}`, 'E_NOT_A_FILE');
  }
  return stat;
}

/** 校验 %PDF- 文件头（PDF 规范允许头部前有最多 1KB 的垃圾字节）。 */
function validatePdfHeader(buffer) {
  if (!buffer || buffer.length === 0) {
    throw new InspectError('PDF 文件为空（0 字节）', 'E_EMPTY_FILE');
  }
  const head = buffer.toString('latin1', 0, Math.min(buffer.length, 1024));
  if (!head.includes('%PDF-')) {
    throw new InspectError(
      '不是合法的 PDF 文件：缺少 %PDF- 文件头。请确认文件未被重命名或损坏',
      'E_NOT_PDF',
    );
  }
}

/**
 * 轻量加密预检：只读文件尾部（trailer / xref 流所在区域），避免为检测而整文件 latin1 解码。
 * 命中形态限定为 `/Encrypt <num> <gen> R` 或 `/Encrypt <<`，
 * 防止正文文本里裸出现的 "/Encrypt" 字符串触发误报。
 */
const ENCRYPT_PROBE_BYTES = 64 * 1024;
const ENCRYPT_REF_RE = /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/;

function detectEncryptMarker(buffer) {
  const start = Math.max(0, buffer.length - ENCRYPT_PROBE_BYTES);
  return ENCRYPT_REF_RE.test(buffer.toString('latin1', start, buffer.length));
}

/** 把页码数组压缩成 `1,3,5-8` 形式。 */
export function formatPageRange(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const parts = [];
  let start = pages[0];
  let prev = pages[0];
  for (let i = 1; i <= pages.length; i += 1) {
    const cur = pages[i];
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = cur;
    prev = cur;
  }
  return parts.join(',');
}

/**
 * 解析 1-based 页码范围表达式：`1`、`1-5`、`1,3,5-8`、`5-`、`-3`。
 * 越界自动钳位，倒序区间自动归一，重复页去重并按升序返回。
 * @returns {{ pages: number[], clamped: boolean, note: string | null }}
 */
export function parsePageRanges(spec, pageCount) {
  const total = Number(pageCount);
  if (!Number.isFinite(total) || total < 1) {
    throw new InspectError(`PDF 页数无效（${pageCount}），无法解析页码范围`, 'E_BAD_RANGE');
  }
  const raw = String(spec ?? '').trim();
  if (!raw) {
    throw new InspectError('页码范围为空，示例：1 或 1-5 或 1,3,5-8', 'E_BAD_RANGE');
  }
  const tokens = raw.split(',').map((t) => t.trim());
  const collected = new Set();
  const notes = [];
  let clamped = false;

  for (const token of tokens) {
    if (token === '') {
      throw new InspectError(`页码范围 "${raw}" 含空片段，请使用 1,3,5-8 形式`, 'E_BAD_RANGE');
    }
    const m = /^(\d*)(?:\s*-\s*(\d*))?$/.exec(token);
    if (!m || (m[1] === '' && (m[2] === undefined || m[2] === ''))) {
      throw new InspectError(
        `无法解析页码范围片段 "${token}"，请使用 1-based 形式如 1 / 1-5 / 1,3,5-8`,
        'E_BAD_RANGE',
      );
    }
    const hasDash = token.includes('-');
    let start = m[1] === '' ? 1 : Number(m[1]);
    let end;
    if (!hasDash) end = start;
    else if (m[2] === undefined || m[2] === '') end = total;
    else end = Number(m[2]);

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < 1) {
      throw new InspectError(
        `页码范围 "${token}" 非法：页码需为 >= 1 的整数`,
        'E_BAD_RANGE',
      );
    }
    if (end < start) {
      notes.push(`区间 "${token}" 为倒序，已按 ${end}-${start} 处理`);
      clamped = true;
      const swap = start;
      start = end;
      end = swap;
    }
    if (start > total || end > total) {
      clamped = true;
      notes.push(`请求页码超出总页数 ${total}，已钳位到 1-${total}`);
    }
    const from = Math.max(1, Math.min(start, total));
    const to = Math.max(1, Math.min(end, total));
    for (let p = from; p <= to; p += 1) collected.add(p);
  }

  const pages = [...collected].sort((a, b) => a - b);
  if (pages.length === 0) {
    throw new InspectError(`页码范围 "${raw}" 未命中任何页面（总页数 ${total}）`, 'E_BAD_RANGE');
  }
  return { pages, clamped, note: notes.length ? [...new Set(notes)].join('；') : null };
}

/* -------------------------------------------------------------------------- */
/* Layer 1：pdfjs-dist 动态探测                                                */
/* -------------------------------------------------------------------------- */

let pdfJsModuleCache;

function pdfJsCandidates() {
  const rel = 'pdfjs-dist/legacy/build/pdf.mjs';
  const list = [rel];
  const envDir = process.env.SUPER_AGENT_SKILLS_NODE_MODULES;
  if (envDir) list.push(pathToFileURL(path.join(envDir, rel)).href);
  // 从脚本目录逐级向上探测 node_modules（覆盖 apps/server/node_modules 与仓库根 node_modules）
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    list.push(pathToFileURL(path.join(dir, 'node_modules', rel)).href);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...new Set(list)];
}

/** 动态探测 pdfjs-dist；不可用时返回 null（由内置引擎接管）。 */
export async function loadPdfJs() {
  if (pdfJsModuleCache !== undefined) return pdfJsModuleCache;
  for (const specifier of pdfJsCandidates()) {
    try {
      const mod = await import(specifier);
      const api = mod?.getDocument ? mod : mod?.default;
      if (api?.getDocument) {
        pdfJsModuleCache = api;
        return api;
      }
    } catch {
      /* 该候选不可用，继续探测下一个 */
    }
  }
  pdfJsModuleCache = null;
  return null;
}

/** 把 pdfjs 的 textContent items 按 transform 的 y 坐标聚合成自然行。 */
function assembleLinesFromItems(items) {
  const rows = new Map();
  for (const item of items ?? []) {
    const str = typeof item?.str === 'string' ? item.str : '';
    if (!str) continue;
    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(transform[4]) || 0;
    const y = Number(transform[5]) || 0;
    const key = Math.round(y);
    let row = rows.get(key);
    if (!row) {
      row = { y, parts: [] };
      rows.set(key, row);
    }
    row.parts.push({ x, width: Number(item.width) || 0, str });
  }
  const ordered = [...rows.values()].sort((a, b) => b.y - a.y);
  const lines = [];
  for (const row of ordered) {
    row.parts.sort((a, b) => a.x - b.x);
    let line = '';
    let prevEnd = null;
    for (const part of row.parts) {
      if (prevEnd !== null && part.x - prevEnd > 1.5 && !line.endsWith(' ') && !part.str.startsWith(' ')) {
        line += ' ';
      }
      line += part.str;
      prevEnd = part.x + part.width;
    }
    const trimmed = line.replace(/\s+$/, '');
    if (trimmed.trim()) lines.push(trimmed);
  }
  return lines.join('\n');
}

async function extractOutlinePdfJs(doc) {
  let raw;
  try {
    raw = await doc.getOutline();
  } catch {
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const walk = async (items) => {
    for (const item of items ?? []) {
      if (out.length >= MAX_OUTLINE_ITEMS) return;
      let page = null;
      try {
        let dest = item?.dest;
        // 命名目标：pdfjs 可能直接给字符串，也可能给 ['name', ...] 数组
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        else if (Array.isArray(dest) && typeof dest[0] === 'string') dest = await doc.getDestination(dest[0]);
        if (Array.isArray(dest) && dest.length > 0) {
          const ref = dest[0];
          if (typeof ref === 'number') page = ref + 1;
          else if (ref && typeof ref === 'object') page = (await doc.getPageIndex(ref)) + 1;
        }
      } catch {
        page = null;
      }
      out.push({ title: String(item?.title ?? '').trim(), page });
      if (Array.isArray(item?.items) && item.items.length) await walk(item.items);
    }
  };
  await walk(raw);
  return out.slice(0, MAX_OUTLINE_ITEMS);
}

function cleanMeta(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

async function openWithPdfJs(pdfjs, buffer) {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
    disableFontFace: true,
  }).promise;

  const pageCount = doc.numPages;
  let info = {};
  try {
    const meta = await doc.getMetadata();
    info = meta?.info ?? {};
  } catch {
    info = {};
  }
  const metadata = {
    title: cleanMeta(info.Title),
    author: cleanMeta(info.Author),
    subject: cleanMeta(info.Subject),
    creator: cleanMeta(info.Creator),
    producer: cleanMeta(info.Producer),
  };
  const outline = await extractOutlinePdfJs(doc);
  const cache = new Map();

  return {
    engine: 'pdfjs',
    pageCount,
    encrypted: false,
    metadata,
    outline,
    warning: null,
    async getPageText(pageNumber) {
      if (cache.has(pageNumber)) return cache.get(pageNumber);
      let text = '';
      try {
        const page = await doc.getPage(pageNumber);
        const content = await page.getTextContent();
        text = assembleLinesFromItems(content?.items);
        try {
          page.cleanup?.();
        } catch {
          /* 忽略清理异常 */
        }
      } catch {
        text = '';
      }
      cache.set(pageNumber, text);
      return text;
    },
    async dispose() {
      try {
        await doc.destroy?.();
      } catch {
        /* 忽略释放异常 */
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Layer 2：内置零依赖 PDF 解析引擎                                             */
/* -------------------------------------------------------------------------- */

/** 读取 PDF literal string（`(...)`），支持转义与嵌套括号。 */
function readLiteralString(src, start) {
  let i = start + 1;
  let depth = 1;
  let out = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      i += 2;
      if (next === undefined) break;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === '(' || next === ')' || next === '\\') out += next;
      else if (next === '\n') { /* 行尾续行，丢弃 */ }
      else if (next === '\r') { if (src[i] === '\n') i += 1; }
      else if (next >= '0' && next <= '7') {
        let oct = next;
        let count = 1;
        while (count < 3 && src[i] >= '0' && src[i] <= '7') {
          oct += src[i];
          i += 1;
          count += 1;
        }
        out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
      } else out += next;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      i += 1;
      if (depth === 0) break;
      out += ch;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { value: out, next: i };
}

/** 读取 PDF hex string（`<FEFF...>`），返回 latin1 字节串。 */
function readHexString(src, start) {
  let i = start + 1;
  let hex = '';
  while (i < src.length && src[i] !== '>') {
    const ch = src[i];
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
    i += 1;
  }
  if (src[i] === '>') i += 1;
  if (hex.length % 2 === 1) hex += '0';
  let out = '';
  for (let k = 0; k < hex.length; k += 2) {
    out += String.fromCharCode(Number.parseInt(hex.slice(k, k + 2), 16));
  }
  return { value: out, next: i };
}

/** PDFDocEncoding / UTF-16BE(BOM) 文本解码（latin1 字节串 → JS 字符串）。 */
function decodePdfText(value) {
  const s = String(value ?? '');
  if (s.startsWith('\xFE\xFF')) {
    const buf = Buffer.from(s.slice(2), 'latin1');
    const swapped = Buffer.from(buf);
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const tmp = swapped[i];
      swapped[i] = swapped[i + 1];
      swapped[i + 1] = tmp;
    }
    return swapped.toString('utf16le');
  }
  if (s.startsWith('\xFF\xFE')) {
    return Buffer.from(s.slice(2), 'latin1').toString('utf16le');
  }
  return s;
}

/** 在 dict 文本里定位 `/Key` 后紧邻的值（字符串/hex 串/名字），避免前缀误命中。 */
function extractDictString(dict, key) {
  const text = String(dict ?? '');
  let from = 0;
  while (from < text.length) {
    const idx = text.indexOf(`/${key}`, from);
    if (idx === -1) return undefined;
    let i = idx + key.length + 1;
    const after = text[i];
    if (after === undefined || /[\s(<[/]/.test(after)) {
      while (i < text.length && /\s/.test(text[i])) i += 1;
      if (text[i] === '(') return decodePdfText(readLiteralString(text, i).value);
      if (text[i] === '<' && text[i + 1] !== '<') return decodePdfText(readHexString(text, i).value);
      if (text[i] === '/') {
        const m = /^\/([^\s/[\]<>()]*)/.exec(text.slice(i));
        return m ? m[1] : undefined;
      }
      return undefined;
    }
    from = idx + key.length + 1;
  }
  return undefined;
}

function matchRef(text, key) {
  const m = new RegExp(`/${key}\\s+(\\d+)\\s+0\\s+R`).exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

function extractRefArray(dict, key) {
  const m = new RegExp(`/${key}\\s*\\[([^\\]]*)\\]`).exec(String(dict ?? ''));
  if (!m) return [];
  const out = [];
  const re = /(\d+)\s+0\s+R/g;
  let mm;
  while ((mm = re.exec(m[1])) !== null) out.push(Number(mm[1]));
  return out;
}

/** 定位 `/stream` 关键字（排除 `endstream`），返回其在字符串中的下标。 */
function findStreamKeyword(s, from, limit) {
  let idx = from;
  for (;;) {
    idx = s.indexOf('stream', idx);
    if (idx === -1 || idx >= limit) return -1;
    const before = s.slice(Math.max(0, idx - 12), idx);
    const after = s[idx + 6];
    if (!/end\s*$/.test(before) && /[\s>]/.test(s[idx - 1] ?? ' ') && (after === '\n' || after === '\r')) {
      return idx;
    }
    idx += 6;
  }
}

/** 扫描整个文件的间接对象表（`N G obj ... endobj`），正确跳过流数据。 */
function scanPdfObjects(latin1) {
  const objects = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(latin1)) !== null) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endobjIdx = latin1.indexOf('endobj', bodyStart);
    const limit = endobjIdx === -1 ? latin1.length : endobjIdx;
    const streamKw = findStreamKeyword(latin1, bodyStart, limit);
    let dictText;
    let streamBuf = null;
    let objEnd;

    if (streamKw !== -1) {
      dictText = latin1.slice(bodyStart, streamKw);
      let dataStart = streamKw + 6;
      if (latin1[dataStart] === '\r') dataStart += 1;
      if (latin1[dataStart] === '\n') dataStart += 1;
      const lenMatch = /\/Length\s+(\d+)(?!\s+0\s+R)/.exec(dictText);
      let dataEnd = -1;
      if (lenMatch) {
        const candidate = dataStart + Number(lenMatch[1]);
        if (candidate <= latin1.length && /^\s*endstream/.test(latin1.slice(candidate, candidate + 24))) {
          dataEnd = candidate;
        }
      }
      if (dataEnd === -1) {
        const es = latin1.indexOf('endstream', dataStart);
        dataEnd = es === -1 ? limit : es;
        while (dataEnd > dataStart && (latin1[dataEnd - 1] === '\n' || latin1[dataEnd - 1] === '\r')) {
          dataEnd -= 1;
        }
      }
      streamBuf = Buffer.from(latin1.slice(dataStart, dataEnd), 'latin1');
      const esIdx = latin1.indexOf('endstream', dataEnd);
      objEnd = esIdx === -1 ? limit : esIdx;
    } else {
      dictText = latin1.slice(bodyStart, limit);
      objEnd = limit;
    }

    objects.set(num, { num, dict: dictText, stream: streamBuf });
    re.lastIndex = Math.max(re.lastIndex, objEnd);
  }
  return objects;
}

/** 取 trailer 字典（`trailer << ... >>`），括号配对扫描。 */
function findTrailerDict(latin1) {
  const idx = latin1.lastIndexOf('trailer');
  if (idx === -1) return null;
  const start = latin1.indexOf('<<', idx);
  if (start === -1) return null;
  let depth = 0;
  let i = start;
  while (i < latin1.length - 1) {
    if (latin1[i] === '<' && latin1[i + 1] === '<') {
      depth += 1;
      i += 2;
      continue;
    }
    if (latin1[i] === '>' && latin1[i + 1] === '>') {
      depth -= 1;
      i += 2;
      if (depth === 0) return latin1.slice(start + 2, i - 2);
      continue;
    }
    i += 1;
  }
  return null;
}

function extractFilters(dict) {
  const m = /\/Filter\s*(\[[^\]]*\]|\/[^\s/[\]<>()]+)/.exec(String(dict ?? ''));
  if (!m) return [];
  const names = [];
  const re = /\/([A-Za-z0-9]+)/g;
  let mm;
  while ((mm = re.exec(m[1])) !== null) names.push(mm[1]);
  return names;
}

/** 解压流对象；不支持的滤镜或解压失败返回 null。 */
function decodeStream(obj, warnings) {
  if (!obj?.stream) return null;
  const filters = extractFilters(obj.dict);
  if (filters.length === 0) return obj.stream;
  if (!filters.includes('FlateDecode')) {
    if (warnings) warnings.add(`流对象 ${obj.num} 使用了未支持的滤镜 ${filters.join('/')}，已跳过`);
    return null;
  }
  try {
    return zlib.inflateSync(obj.stream, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
      if (warnings) warnings.add(`流对象 ${obj.num} 解压后超过 ${formatSize(MAX_DECOMPRESSED_BYTES)}，已跳过`);
      return null;
    }
    try {
      return zlib.inflateRawSync(obj.stream, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch {
      return null;
    }
  }
}

/* ------------------------- 内容流文本提取（BT...ET） ----------------------- */

const WHITESPACE_RE = /[\s\f\0]/;
const DELIMITER_RE = /[\s\f\0/[\]<>()%]/;

/** 极简 PDF 内容流分词器：产出 string / number / name / array / operator。 */
function tokenizeContentStream(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (WHITESPACE_RE.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '%') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      const r = readLiteralString(src, i);
      tokens.push({ type: 'string', value: r.value });
      i = r.next;
      continue;
    }
    if (ch === '<' && src[i + 1] === '<') {
      tokens.push({ type: 'dict-open' });
      i += 2;
      continue;
    }
    if (ch === '>' && src[i + 1] === '>') {
      tokens.push({ type: 'dict-close' });
      i += 2;
      continue;
    }
    if (ch === '<') {
      const r = readHexString(src, i);
      tokens.push({ type: 'string', value: r.value });
      i = r.next;
      continue;
    }
    if (ch === '[') {
      tokens.push({ type: 'array-open' });
      i += 1;
      continue;
    }
    if (ch === ']') {
      tokens.push({ type: 'array-close' });
      i += 1;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      let name = '';
      while (j < n && !DELIMITER_RE.test(src[j])) {
        name += src[j];
        j += 1;
      }
      tokens.push({ type: 'name', value: name });
      i = j;
      continue;
    }
    let j = i;
    let word = '';
    while (j < n && !DELIMITER_RE.test(src[j])) {
      word += src[j];
      j += 1;
    }
    if (word === '') {
      i += 1;
      continue;
    }
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(word)) tokens.push({ type: 'number', value: Number(word) });
    else tokens.push({ type: 'operator', value: word });
    i = j;
  }
  return tokens;
}

/** 把 TJ 数组（字符串 + 字距调整数字）拼成文本，大负向调整视为词间空格。 */
function tjArrayToText(items) {
  let out = '';
  for (const item of items ?? []) {
    if (item?.type === 'string') out += decodePdfText(item.value);
    else if (item?.type === 'number' && item.value <= -180) out += ' ';
  }
  return out;
}

// 从内容流中提取 BT...ET 内的文本，按 Td / TD / T* / Tm 操作符切分为自然行。
export function extractTextFromContent(content) {
  const src = String(content ?? '');
  if (!src.includes('BT')) return '';
  const tokens = tokenizeContentStream(src);
  const lines = [];
  let current = '';
  let inText = false;

  const flushLine = () => {
    const trimmed = current.replace(/\s+$/, '');
    if (trimmed.trim()) lines.push(trimmed);
    current = '';
  };

  let stack = [[]];
  for (const tok of tokens) {
    if (tok.type === 'array-open') {
      stack.push([]);
      continue;
    }
    if (tok.type === 'array-close') {
      if (stack.length > 1) {
        const arr = stack.pop();
        stack[stack.length - 1].push({ type: 'array', items: arr });
      }
      continue;
    }
    if (tok.type !== 'operator') {
      stack[stack.length - 1].push(tok);
      continue;
    }
    const operands = stack[0];
    const op = tok.value;
    if (op === 'BT') {
      inText = true;
      flushLine();
    } else if (op === 'ET') {
      inText = false;
      flushLine();
    } else if (inText && (op === 'Tj' || op === "'" || op === '"')) {
      if (op !== 'Tj') flushLine();
      const last = [...operands].reverse().find((o) => o?.type === 'string');
      if (last) current += decodePdfText(last.value);
    } else if (inText && op === 'TJ') {
      const arr = [...operands].reverse().find((o) => o?.type === 'array');
      if (arr) current += tjArrayToText(arr.items);
    } else if (inText && (op === 'Td' || op === 'TD')) {
      const nums = operands.filter((o) => o?.type === 'number');
      const ty = nums.length >= 2 ? nums[nums.length - 1].value : 0;
      if (ty !== 0) flushLine();
      else if (current && !current.endsWith(' ')) current += ' ';
    } else if (inText && (op === 'T*' || op === 'Tm')) {
      flushLine();
    }
    stack = [[]];
  }
  flushLine();
  return lines
    .map((line) => line.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''))
    .filter((line) => line.trim() !== '')
    .join('\n');
}

/* ----------------------------- 页面树 / 大纲 / Info ------------------------ */

function walkPageTree(objects, num, out, visited, depth) {
  if (depth > MAX_PAGE_TREE_DEPTH || visited.has(num)) return;
  const obj = objects.get(num);
  if (!obj) return;
  visited.add(num);
  const dict = obj.dict;
  if (/\/Type\s*\/Pages\b/.test(dict)) {
    for (const kid of extractRefArray(dict, 'Kids')) walkPageTree(objects, kid, out, visited, depth + 1);
    return;
  }
  if (/\/Type\s*\/Page\b/.test(dict)) out.push(num);
}

function resolvePageObjects(objects, trailerText) {
  const pages = [];
  const rootRef = trailerText ? matchRef(trailerText, 'Root') : null;
  if (rootRef && objects.has(rootRef)) {
    const pagesRef = matchRef(objects.get(rootRef).dict, 'Pages');
    if (pagesRef && objects.has(pagesRef)) {
      walkPageTree(objects, pagesRef, pages, new Set(), 0);
    }
  }
  if (pages.length === 0) {
    for (const obj of [...objects.values()].sort((a, b) => a.num - b.num)) {
      if (/\/Type\s*\/Page\b/.test(obj.dict) && !/\/Type\s*\/Pages\b/.test(obj.dict)) pages.push(obj.num);
    }
  }
  return pages;
}

function resolveDestPage(dict, pageIndexByNum) {
  let m = /\/Dest\s*\[\s*(\d+)\s+0\s+R/.exec(dict) || /\/D\s*\[\s*(\d+)\s+0\s+R/.exec(dict);
  if (m) {
    const idx = pageIndexByNum.get(Number(m[1]));
    return idx === undefined ? null : idx + 1;
  }
  m = /\/Dest\s*\[\s*(\d+)\s+\//.exec(dict) || /\/D\s*\[\s*(\d+)\s+\//.exec(dict);
  if (m) {
    const idx = Number(m[1]);
    return idx + 1 <= pageIndexByNum.size ? idx + 1 : null;
  }
  return null;
}

function extractOutlineBuiltin(objects, trailerText, pageIndexByNum) {
  const rootRef = trailerText ? matchRef(trailerText, 'Root') : null;
  if (!rootRef || !objects.has(rootRef)) return [];
  const outlinesRef = matchRef(objects.get(rootRef).dict, 'Outlines');
  if (!outlinesRef || !objects.has(outlinesRef)) return [];
  const first = matchRef(objects.get(outlinesRef).dict, 'First');
  if (!first) return [];
  const out = [];
  const visited = new Set();
  const walk = (startNum) => {
    let cur = startNum;
    while (cur && objects.has(cur) && !visited.has(cur) && out.length < MAX_OUTLINE_ITEMS) {
      visited.add(cur);
      const dict = objects.get(cur).dict;
      const title = extractDictString(dict, 'Title');
      out.push({
        title: String(title ?? '').trim(),
        page: resolveDestPage(dict, pageIndexByNum),
      });
      const child = matchRef(dict, 'First');
      if (child) walk(child);
      cur = matchRef(dict, 'Next');
    }
  };
  walk(first);
  return out.slice(0, MAX_OUTLINE_ITEMS);
}

function extractInfoBuiltin(objects, trailerText) {
  const empty = { title: null, author: null, subject: null, creator: null, producer: null };
  let infoDict = null;
  const infoRef = trailerText ? matchRef(trailerText, 'Info') : null;
  if (infoRef && objects.has(infoRef)) {
    infoDict = objects.get(infoRef).dict;
  } else {
    for (const obj of objects.values()) {
      if (obj.stream) continue;
      if (/\/Type\s*\/Page\b/.test(obj.dict)) continue;
      if (/\/(Title|Author|Subject|Creator|Producer)\b/.test(obj.dict)) {
        infoDict = obj.dict;
        break;
      }
    }
  }
  if (!infoDict) return empty;
  return {
    title: cleanMeta(extractDictString(infoDict, 'Title')),
    author: cleanMeta(extractDictString(infoDict, 'Author')),
    subject: cleanMeta(extractDictString(infoDict, 'Subject')),
    creator: cleanMeta(extractDictString(infoDict, 'Creator')),
    producer: cleanMeta(extractDictString(infoDict, 'Producer')),
  };
}

/** 内置引擎入口：解析整本 PDF（页文本按需提取 + 缓存）。 */
function openBuiltinDoc(buffer) {
  const latin1 = buffer.toString('latin1');
  const objects = scanPdfObjects(latin1);
  if (objects.size === 0) {
    throw new InspectError(
      'PDF 文件损坏：未找到任何 PDF 对象（可能被截断或非标准封装）',
      'E_PDF_CORRUPT',
    );
  }
  const trailerText = findTrailerDict(latin1);
  const encryptHit = /\/Encrypt\b/.test(trailerText ?? '')
    || [...objects.values()].some((obj) => /\/Encrypt\b/.test(obj.dict));
  if (encryptHit) {
    throw new InspectError(
      'PDF 已加密（检测到 /Encrypt），本工具不破解加密文档；请先解除密码保护/权限限制后再读取',
      'E_PDF_ENCRYPTED',
    );
  }

  const pageObjects = resolvePageObjects(objects, trailerText);
  if (pageObjects.length === 0) {
    throw new InspectError(
      'PDF 文件损坏：未解析到任何页面对象（/Type /Page）',
      'E_PDF_CORRUPT',
    );
  }
  const pageIndexByNum = new Map(pageObjects.map((num, idx) => [num, idx]));
  const warnings = new Set();
  const cache = new Map();

  const pageContentRefs = (pageNum) => {
    const dict = objects.get(pageNum)?.dict ?? '';
    const arr = extractRefArray(dict, 'Contents');
    if (arr.length) return arr;
    const single = matchRef(dict, 'Contents');
    return single ? [single] : [];
  };

  // 兜底：页面未声明 /Contents 时，退化为扫描所有可解压且含 BT 的流
  let fallbackStreamNums = null;
  const getFallbackStreamNums = () => {
    if (fallbackStreamNums) return fallbackStreamNums;
    fallbackStreamNums = [];
    for (const obj of objects.values()) {
      if (!obj.stream) continue;
      const decoded = decodeStream(obj, null);
      if (!decoded) continue;
      if (decoded.toString('latin1').includes('BT')) fallbackStreamNums.push(obj.num);
    }
    return fallbackStreamNums;
  };

  const getPageText = (pageNumber) => {
    if (cache.has(pageNumber)) return cache.get(pageNumber);
    const pageNum = pageObjects[pageNumber - 1];
    if (pageNum === undefined) return '';
    let refs = pageContentRefs(pageNum);
    if (refs.length === 0) refs = getFallbackStreamNums();
    const chunks = [];
    for (const ref of refs) {
      const obj = objects.get(ref);
      if (!obj) continue;
      const decoded = decodeStream(obj, warnings);
      if (!decoded) continue;
      const text = extractTextFromContent(decoded.toString('latin1'));
      if (text) chunks.push(text);
    }
    const text = chunks.join('\n');
    cache.set(pageNumber, text);
    return text;
  };

  const metadata = extractInfoBuiltin(objects, trailerText);
  const outline = extractOutlineBuiltin(objects, trailerText, pageIndexByNum);
  const warningParts = [BUILTIN_ENGINE_WARNING];
  if (warnings.size) warningParts.push(`解析告警：${[...warnings].join('；')}`);

  return {
    engine: 'builtin-fallback',
    pageCount: pageObjects.length,
    encrypted: false,
    metadata,
    outline,
    warning: warningParts.join(' '),
    async getPageText(pageNumber) {
      return getPageText(pageNumber);
    },
    async dispose() {},
  };
}

/* -------------------------------------------------------------------------- */
/* 文档加载（Layer 1 → Layer 2 渐进降级）                                       */
/* -------------------------------------------------------------------------- */

async function loadPdfDocument(filePath) {
  const stat = assertReadableFile(filePath);
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (err) {
    throw new InspectError(`读取文件失败: ${filePath}（${err?.message ?? err}）`, 'E_READ_FAILED');
  }
  validatePdfHeader(buffer);
  // 加密前置拦截：pdfjs 对「仅声明 /Encrypt 但对象悬空」的畸形文档会静默放行，
  // 因此在进入引擎前先做一次与引擎无关的 /Encrypt 存在性检查。
  if (detectEncryptMarker(buffer)) {
    throw new InspectError(
      'PDF 已加密（检测到 /Encrypt），本工具不破解加密文档；请先解除密码保护/权限限制后再读取',
      'E_PDF_ENCRYPTED',
    );
  }

  const pdfjs = await loadPdfJs();
  if (pdfjs) {
    try {
      const doc = await openWithPdfJs(pdfjs, buffer);
      return { ...doc, file: filePath, sizeBytes: stat.size };
    } catch (err) {
      const name = err?.name ?? '';
      if (name === 'PasswordException') {
        throw new InspectError(
          'PDF 已加密（需要密码），本工具不破解加密文档；请先解除密码保护后再读取',
          'E_PDF_ENCRYPTED',
        );
      }
      // pdfjs 解析失败 → 继续尝试内置引擎（部分畸形 PDF 内置引擎反而能读到文本）
    }
  }
  const doc = openBuiltinDoc(buffer);
  return { ...doc, file: filePath, sizeBytes: stat.size };
}

/* -------------------------------------------------------------------------- */
/* 对外核心 API                                                                */
/* -------------------------------------------------------------------------- */

/** summary：紧凑概览（页数 / 元数据 / 大纲 / 前页预览 / 扫描件启发式）。 */
export async function inspectPdfSummary(filePath) {
  const doc = await loadPdfDocument(filePath);
  try {
    const pageCount = doc.pageCount;
    const samplePages = [];
    const sampleCount = Math.min(SAMPLE_PAGE_COUNT, pageCount);
    for (let p = 1; p <= sampleCount; p += 1) {
      const text = await doc.getPageText(p);
      samplePages.push({
        page: p,
        charCount: text.length,
        preview: truncateText(text, SAMPLE_PAGE_CHARS),
      });
    }

    const probeCount = Math.min(SCANNED_PROBE_PAGES, pageCount);
    let probeChars = 0;
    for (let p = 1; p <= probeCount; p += 1) probeChars += (await doc.getPageText(p)).length;
    const scannedLikely = pageCount > 0 && probeChars / probeCount < SCANNED_CHAR_THRESHOLD;

    const warnings = [];
    if (doc.warning) warnings.push(doc.warning);
    if (scannedLikely) {
      warnings.push(
        `前 ${probeCount} 页仅提取到 ${probeChars} 个字符，疑似扫描版 PDF（图片型文本）：`
        + '请先转图后走 OCR，或使用图像/多模态能力读取。',
      );
    }

    return {
      ok: true,
      engine: doc.engine,
      file: filePath,
      sizeBytes: doc.sizeBytes,
      sizeText: formatSize(doc.sizeBytes),
      pageCount,
      encrypted: doc.encrypted,
      metadata: doc.metadata,
      outline: doc.outline.slice(0, MAX_OUTLINE_ITEMS),
      samplePages,
      scannedLikely,
      warning: warnings.length ? warnings.join(' ') : null,
    };
  } finally {
    await doc.dispose?.();
  }
}

/** read：按页切片读取，受 maxChars 硬约束，超限截断并给出 nextPages 建议。 */
export async function readPdfPages(filePath, options = {}) {
  const maxChars = Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0
    ? Math.floor(Number(options.maxChars))
    : DEFAULT_MAX_CHARS;
  const rangeSpec = options.pages === undefined || options.pages === null || String(options.pages).trim() === ''
    ? '1-'
    : String(options.pages);

  const doc = await loadPdfDocument(filePath);
  try {
    const pageCount = doc.pageCount;
    const { pages: requestedPages, clamped, note } = parsePageRanges(rangeSpec, pageCount);

    const pages = [];
    let used = 0;
    let truncated = false;
    let nextPages = null;

    for (let i = 0; i < requestedPages.length; i += 1) {
      const pageNumber = requestedPages[i];
      const text = await doc.getPageText(pageNumber);
      const remaining = maxChars - used;
      if (remaining <= 0) {
        truncated = true;
        nextPages = formatPageRange(requestedPages.slice(i));
        break;
      }
      if (text.length > remaining) {
        const slice = text.slice(0, remaining);
        pages.push({ page: pageNumber, charCount: slice.length, text: slice });
        used += slice.length;
        truncated = true;
        nextPages = formatPageRange(requestedPages.slice(i));
        break;
      }
      pages.push({ page: pageNumber, charCount: text.length, text });
      used += text.length;
    }

    return {
      ok: true,
      engine: doc.engine,
      file: filePath,
      pageCount,
      rangeSpec,
      requestedPages,
      clamped,
      rangeNote: note,
      pages,
      truncated,
      totalChars: used,
      maxChars,
      nextPages,
      warning: doc.warning ?? null,
    };
  } finally {
    await doc.dispose?.();
  }
}

/** search：按页检索关键词/正则，返回 page + index 锚点与上下文片段。 */
export async function searchPdfText(filePath, options = {}) {
  const query = String(options.query ?? '');
  if (query === '') {
    throw new InspectError('search 需要 --query 关键词', 'E_MISSING_QUERY');
  }
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
    ? Math.floor(Number(options.limit))
    : DEFAULT_SEARCH_LIMIT;
  const contextChars = Number.isFinite(Number(options.context)) && Number(options.context) >= 0
    ? Math.floor(Number(options.context))
    : DEFAULT_CONTEXT_CHARS;
  const ignoreCase = Boolean(options.ignoreCase);
  const useRegex = Boolean(options.regex);

  let pattern;
  try {
    pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(pattern, ignoreCase ? 'gi' : 'g');
  } catch (err) {
    throw new InspectError(`正则表达式非法: ${query}（${err?.message ?? err}）`, 'E_BAD_REGEX');
  }

  const doc = await loadPdfDocument(filePath);
  try {
    const pageCount = doc.pageCount;
    const rangeSpec = options.pages === undefined || options.pages === null || String(options.pages).trim() === ''
      ? null
      : String(options.pages);
    const range = rangeSpec ? parsePageRanges(rangeSpec, pageCount) : null;
    const targetPages = range ? range.pages : Array.from({ length: pageCount }, (_, i) => i + 1);

    const matches = [];
    let totalMatches = 0;
    let truncated = false;

    for (const pageNumber of targetPages) {
      const text = await doc.getPageText(pageNumber);
      if (!text) continue;
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(text)) !== null) {
        if (m[0].length === 0) {
          pattern.lastIndex += 1;
          if (pattern.lastIndex > text.length) break;
          continue;
        }
        totalMatches += 1;
        if (matches.length < limit) {
          const start = Math.max(0, m.index - contextChars);
          const end = Math.min(text.length, m.index + m[0].length + contextChars);
          const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
          matches.push({
            page: pageNumber,
            index: m.index,
            length: m[0].length,
            snippet: `${start > 0 ? '…' : ''}${raw}${end < text.length ? '…' : ''}`,
          });
        } else {
          truncated = true;
        }
        if (totalMatches >= MAX_SCAN_MATCHES) {
          truncated = true;
          break;
        }
      }
      if (totalMatches >= MAX_SCAN_MATCHES) break;
    }

    return {
      ok: true,
      engine: doc.engine,
      file: filePath,
      query,
      regex: useRegex,
      ignoreCase,
      pageCount,
      rangeSpec,
      searchedPages: targetPages,
      searchedPageCount: targetPages.length,
      totalMatches,
      truncated,
      limit,
      matches,
      warning: doc.warning ?? null,
    };
  } finally {
    await doc.dispose?.();
  }
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

const HELP_TEXT = `doc-cad-reader / inspect-pdf —— PDF 渐进切片读取（纯 Node，无 Python）

用法:
  node inspect-pdf.mjs summary <file>
  node inspect-pdf.mjs read    <file> [--pages <range>] [--max-chars <N>]
  node inspect-pdf.mjs search  <file> --query <keyword> [options]

命令:
  summary   返回页数/元数据/大纲/前页预览/扫描件启发式（目标 < 4KB，先看这个）
  read      按页切片读取正文，受 --max-chars 硬约束，超限截断并给 nextPages 建议
  search    按页检索关键词或正则，返回 { page, index, snippet } 锚点

选项:
  --pages <range>            页码范围，1-based，支持 1 / 1-5 / 1,3,5-8 / 5-（到末页）
  --max-chars <N>            read 单次返回字符上限，默认 ${DEFAULT_MAX_CHARS}
  --query <keyword>          search 关键词（配合 --regex 时为正则源码）
  --regex                    search 按正则匹配
  --ignore-case              search 忽略大小写
  --limit <N>                search 最大命中数，默认 ${DEFAULT_SEARCH_LIMIT}
  --context <chars>          search 片段前后文长度，默认 ${DEFAULT_CONTEXT_CHARS}
  --json                     输出 JSON（默认即为 JSON，保留该开关便于统一调用）
  --help, -h                 显示本帮助

示例:
  node inspect-pdf.mjs summary ./manual.pdf
  node inspect-pdf.mjs read ./manual.pdf --pages 3-8 --max-chars 8000
  node inspect-pdf.mjs read ./manual.pdf --pages 1,3,5-8
  node inspect-pdf.mjs search ./manual.pdf --query 验收 --ignore-case --limit 10
  node inspect-pdf.mjs search ./manual.pdf --query "第[0-9]+章" --regex --pages 1-20

说明:
  - 解析引擎双层：优先动态加载 pdfjs-dist（真实排版/大纲），未安装时降级到内置
    纯 Node 引擎（engine 字段标记为 builtin-fallback 并附 warning）。
  - 全流程仅用 Node 内置模块（node:fs / node:zlib），不需要 Python 或原生插件。
  - 报错以结构化 JSON 输出到 stderr，并返回非 0 退出码。
`;

/** 解析 argv（支持 `--key value` 与 `--key=value`）。 */
export function parseArgv(argv) {
  const positional = [];
  const flags = {};
  const booleanFlags = new Set(['help', 'json', 'ignore-case', 'regex', 'version']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 2) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    if (booleanFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new InspectError(`选项 --${key} 缺少参数值`, 'E_BAD_ARGS');
    }
    i += 1;
    flags[key] = value;
  }
  return { positional, flags };
}

function toPositiveInt(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new InspectError(`选项 --${name} 需要正整数，收到 "${value}"`, 'E_BAD_ARGS');
  }
  return n;
}

function toNonNegativeInt(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new InspectError(`选项 --${name} 需要非负整数，收到 "${value}"`, 'E_BAD_ARGS');
  }
  return n;
}

/**
 * CLI 主入口，返回退出码（0 成功 / 1 失败）。
 * @param {string[]} argv 不含 node 与脚本路径
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s) => process.stderr.write(s));
  try {
    const { positional, flags } = parseArgv(argv);
    if (flags.help) {
      stdout(`${HELP_TEXT}\n`);
      return 0;
    }
    if (positional.length === 0) {
      stdout(`${HELP_TEXT}\n`);
      return 1;
    }
    const [command, file] = positional;
    if (!file) throw new InspectError(`命令 ${command} 需要指定 PDF 文件路径`, 'E_MISSING_FILE');

    let payload;
    if (command === 'summary') {
      payload = await inspectPdfSummary(file);
    } else if (command === 'read') {
      payload = await readPdfPages(file, {
        pages: flags.pages,
        maxChars: toPositiveInt(flags['max-chars'], 'max-chars'),
      });
    } else if (command === 'search') {
      payload = await searchPdfText(file, {
        query: flags.query,
        pages: flags.pages,
        regex: Boolean(flags.regex),
        ignoreCase: Boolean(flags['ignore-case']),
        limit: toPositiveInt(flags.limit, 'limit'),
        context: toNonNegativeInt(flags.context, 'context'),
      });
    } else {
      throw new InspectError(
        `未知命令 "${command}"，可用命令：summary / read / search`,
        'E_UNKNOWN_COMMAND',
      );
    }
    stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  } catch (error) {
    const isKnown = error instanceof InspectError;
    const code = isKnown ? error.code : 'E_INTERNAL';
    stderr(`${JSON.stringify({
      ok: false,
      code,
      error: {
        code,
        message: error?.message ?? String(error),
      },
    }, null, 2)}\n`);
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
