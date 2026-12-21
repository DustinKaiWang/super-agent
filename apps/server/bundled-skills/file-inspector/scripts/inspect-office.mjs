#!/usr/bin/env node
/**
 * file-inspector / Wave 1A —— 统一渐进切片 CLI + 可导入库
 *
 * 零外部依赖（仅 Node >= 22 内置模块），面向 Agent 的「先摘要、再切片、后定位」三段式读取：
 *   summary <file>   紧凑 JSON 概览（目标 < 4KB）
 *   read    <file>   按需切片读取，受 --max-chars 硬约束
 *   search  <file>   关键词全文定位，返回锚点便于精准跳读
 *
 * 支持格式：.docx / .xlsx / .pptx / .csv / .tsv / .txt / .md / .json / .log
 *          / .err / .out / .ini / .cfg / .conf / .yml / .yaml / .xml / .toml / .properties
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readZipIndex,
  readZipEntryText,
  decodeXmlEntities,
  stripXmlTags,
} from './_zip.mjs';

export const DEFAULT_MAX_CHARS = 12000;
export const DEFAULT_SEARCH_LIMIT = 20;

const MAX_SHEET_ROWS = 100000;
const MAX_HEADINGS_IN_SUMMARY = 60;
const MAX_SHEETS_IN_SUMMARY = 40;
const MAX_SLIDES_IN_SUMMARY = 120;
const MAX_PREVIEW_CHARS = 200;

const OFFICE_EXT = new Set(['.docx', '.xlsx', '.pptx']);
const TEXT_EXT = new Set([
  '.csv', '.tsv', '.txt', '.md', '.json', '.log',
  '.err', '.out', '.ini', '.cfg', '.conf', '.yml', '.yaml', '.xml', '.toml', '.properties',
]);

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

function truncateText(text, max = MAX_PREVIEW_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…(${s.length}字)`;
}

function detectFormat(filePath) {
  const ext = path.extname(String(filePath)).toLowerCase();
  if (OFFICE_EXT.has(ext)) return ext.slice(1);
  if (TEXT_EXT.has(ext)) return ext.slice(1);
  throw new InspectError(
    `不支持的文件格式: ${ext || '(无扩展名)'}，当前支持 .docx/.xlsx/.pptx/.csv/.tsv/.txt/.md/.json/.log/.err/.out/.ini/.cfg/.conf/.yml/.yaml/.xml/.toml/.properties`,
    'E_UNSUPPORTED_FORMAT',
  );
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

/**
 * 解析 1-based 闭区间表达式：`1-40`、`7`、`5-`、`-20`。
 * 返回 { start, end }（已按 total 钳制）。
 */
export function parseRangeSpec(spec, total, unitLabel = '条目') {
  const raw = String(spec ?? '').trim();
  if (!raw) throw new InspectError('区间表达式为空，示例：1-40', 'E_BAD_RANGE');
  const m = /^(\d*)(?:\s*-\s*(\d*))?$/.exec(raw);
  if (!m) {
    throw new InspectError(`无法解析区间 "${raw}"，请使用 1-based 形式如 1-40`, 'E_BAD_RANGE');
  }
  const hasDash = raw.includes('-');
  let start = m[1] === '' ? 1 : Number(m[1]);
  let end = m[2] === undefined || m[2] === '' ? (hasDash ? total : start) : Number(m[2]);
  if (!hasDash) end = start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < 1) {
    throw new InspectError(`区间 "${raw}" 非法：${unitLabel}序号需为 >= 1 的整数`, 'E_BAD_RANGE');
  }
  if (end < start) {
    throw new InspectError(`区间 "${raw}" 非法：结束序号小于起始序号`, 'E_BAD_RANGE');
  }
  if (total <= 0) return { start, end, empty: true };
  const clampedStart = Math.min(start, total);
  const clampedEnd = Math.min(end, total);
  return { start: clampedStart, end: clampedEnd, empty: clampedStart > clampedEnd, outOfRange: start > total };
}

/* -------------------------------------------------------------------------- */
/* XML 小工具                                                                  */
/* -------------------------------------------------------------------------- */

/** 顺序扫描指定标签块（不递归），返回 { tag, attrs, inner, offset }。 */
function scanXmlBlocks(xml, tags) {
  const re = new RegExp(`<(${tags.join('|')})(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</\\1\\s*>)`, 'g');
  const blocks = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    blocks.push({ tag: m[1], attrs: m[2] ?? '', inner: m[3] ?? '', offset: m.index });
  }
  return blocks;
}

function getAttr(attrs, name) {
  const a = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(attrs)
    ?? new RegExp(`(?:^|\\s)${name}\\s*=\\s*'([^']*)'`).exec(attrs);
  return a ? decodeXmlEntities(a[1]) : undefined;
}

/** 提取 XML 片段中所有指定文本标签的内容并拼接。 */
function collectTagText(xml, tagNames) {
  const re = new RegExp(`<(${tagNames.join('|')})(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</\\1\\s*>)`, 'g');
  let out = '';
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (m[3]) out += decodeXmlEntities(stripXmlTags(m[3]));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* DOCX                                                                        */
/* -------------------------------------------------------------------------- */

function headingLevelFromName(name) {
  const s = String(name ?? '').trim();
  if (!s) return 0;
  let m = /^(?:heading|h)\s*([1-9])$/i.exec(s);
  if (m) return Number(m[1]);
  m = /^标题\s*([1-9])$/.exec(s);
  if (m) return Number(m[1]);
  if (/^标题$/.test(s)) return 1;
  if (/^[1-9]$/.test(s)) return Number(s);
  return 0;
}

function extractDocxParagraphText(inner) {
  // w:pPr 内含 <w:tab .../> 制表位定义、w:rPr 内含属性，必须先剥离再提取文本节点。
  const cleaned = inner
    .replace(/<w:pPr(?=[\s/>])[\s\S]*?<\/w:pPr\s*>/g, '')
    .replace(/<w:rPr(?=[\s/>])[\s\S]*?<\/w:rPr\s*>/g, '');
  const re = /<(w:t|w:tab|w:br|w:cr)(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/g;
  let out = '';
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    if (m[1] === 'w:tab') out += '\t';
    else if (m[1] === 'w:br' || m[1] === 'w:cr') out += '\n';
    else out += decodeXmlEntities(stripXmlTags(m[3] ?? ''));
  }
  return out;
}

function parseDocxStyleNames(xml) {
  const map = new Map();
  for (const st of scanXmlBlocks(xml, ['w:style'])) {
    const id = getAttr(st.attrs, 'w:styleId');
    if (!id) continue;
    const nameBlock = scanXmlBlocks(st.inner, ['w:name'])[0];
    const name = nameBlock ? getAttr(nameBlock.attrs, 'w:val') : undefined;
    map.set(id, name ?? id);
  }
  return map;
}

function parseDocxTable(inner, index) {
  const rows = [];
  for (const tr of scanXmlBlocks(inner, ['w:tr'])) {
    const cells = [];
    for (const tc of scanXmlBlocks(tr.inner, ['w:tc'])) {
      const texts = scanXmlBlocks(tc.inner, ['w:p'])
        .map((p) => extractDocxParagraphText(p.inner).replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      cells.push(texts.join(' '));
    }
    rows.push(cells);
  }
  return {
    index,
    rowCount: rows.length,
    colCount: rows.reduce((max, r) => Math.max(max, r.length), 0),
    rows,
  };
}

/** 解析 .docx Buffer 为结构化段落与表格。 */
export function parseDocxBuffer(buffer) {
  const zip = readZipIndex(buffer);
  if (!zip.entries.has('word/document.xml')) {
    throw new InspectError('DOCX 缺少 word/document.xml，不是有效的 Word 文档', 'E_BAD_DOCX');
  }
  const styleNames = zip.entries.has('word/styles.xml')
    ? parseDocxStyleNames(readZipEntryText(buffer, zip, 'word/styles.xml'))
    : new Map();
  const docXml = readZipEntryText(buffer, zip, 'word/document.xml');
  const bodyMatch = /<w:body(?=[\s/>])[^>]*>([\s\S]*)<\/w:body\s*>/.exec(docXml);
  const body = bodyMatch ? bodyMatch[1] : docXml;

  const paragraphs = [];
  const tables = [];
  for (const block of scanXmlBlocks(body, ['w:p', 'w:tbl'])) {
    if (block.tag === 'w:tbl') {
      tables.push(parseDocxTable(block.inner, tables.length + 1));
      continue;
    }
    const pPr = scanXmlBlocks(block.inner, ['w:pPr'])[0];
    let styleId;
    let outlineLvl;
    if (pPr) {
      const pStyle = scanXmlBlocks(pPr.inner, ['w:pStyle'])[0];
      if (pStyle) styleId = getAttr(pStyle.attrs, 'w:val');
      const outline = scanXmlBlocks(pPr.inner, ['w:outlineLvl'])[0];
      if (outline) {
        const v = Number(getAttr(outline.attrs, 'w:val'));
        if (Number.isFinite(v) && v >= 0 && v < 9) outlineLvl = v + 1;
      }
    }
    const styleName = styleId ? (styleNames.get(styleId) ?? styleId) : undefined;
    const headingLevel = headingLevelFromName(styleName) || headingLevelFromName(styleId) || outlineLvl || 0;
    paragraphs.push({
      index: paragraphs.length + 1,
      style: styleName ?? null,
      headingLevel,
      text: extractDocxParagraphText(block.inner).replace(/\u00a0/g, ' ').trim(),
    });
  }
  return { paragraphs, tables };
}

/* -------------------------------------------------------------------------- */
/* XLSX                                                                        */
/* -------------------------------------------------------------------------- */

function parseSharedStrings(xml) {
  const cleaned = xml.replace(/<rPh(?=[\s/>])[\s\S]*?<\/rPh\s*>/g, '');
  return scanXmlBlocks(cleaned, ['si']).map((si) => collectTagText(si.inner, ['t']));
}

function parseRels(xml) {
  const map = new Map();
  for (const rel of scanXmlBlocks(xml, ['Relationship'])) {
    const id = getAttr(rel.attrs, 'Id');
    const target = getAttr(rel.attrs, 'Target');
    if (id && target) map.set(id, target);
  }
  return map;
}

function resolveXlsxTarget(target, fallbackIndex) {
  if (!target) return `xl/worksheets/sheet${fallbackIndex}.xml`;
  let t = String(target).replace(/\\/g, '/');
  if (t.startsWith('/')) t = t.slice(1);
  else if (!t.startsWith('xl/')) t = `xl/${t}`;
  return path.posix.normalize(t);
}

function colLettersToIndex(letters) {
  let n = 0;
  for (const ch of String(letters).toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) return -1;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

function parseWorksheet(xml, sharedStrings) {
  const rowsByNumber = new Map();
  const rowNumbers = [];
  let colCount = 0;
  let truncatedRows = false;

  for (const rowBlock of scanXmlBlocks(xml, ['row'])) {
    if (rowNumbers.length >= MAX_SHEET_ROWS) {
      truncatedRows = true;
      break;
    }
    const declared = Number(getAttr(rowBlock.attrs, 'r'));
    const rowNumber = Number.isFinite(declared) && declared > 0 ? declared : rowNumbers.length + 1;
    const cells = [];
    let seq = 0;
    for (const cell of scanXmlBlocks(rowBlock.inner, ['c'])) {
      const ref = getAttr(cell.attrs, 'r');
      const type = getAttr(cell.attrs, 't') ?? 'n';
      let colIndex = -1;
      if (ref) {
        const letters = /^([A-Za-z]+)/.exec(ref);
        if (letters) colIndex = colLettersToIndex(letters[1]);
      }
      if (colIndex < 0) colIndex = seq;
      seq = colIndex + 1;

      const vBlock = scanXmlBlocks(cell.inner, ['v'])[0];
      const isBlock = scanXmlBlocks(cell.inner, ['is'])[0];
      const rawValue = vBlock ? decodeXmlEntities(stripXmlTags(vBlock.inner)).trim() : '';
      let value = '';
      if (type === 's') {
        const idx = Number(rawValue);
        value = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? '') : '';
      } else if (type === 'inlineStr') {
        value = isBlock ? collectTagText(isBlock.inner, ['t']) : rawValue;
      } else if (type === 'b') {
        value = rawValue === '1' ? 'TRUE' : 'FALSE';
      } else if (type === 'str' || type === 'e') {
        value = rawValue;
      } else {
        value = rawValue;
      }
      while (cells.length < colIndex) cells.push('');
      cells[colIndex] = value;
    }
    colCount = Math.max(colCount, cells.length);
    rowsByNumber.set(rowNumber, cells);
    rowNumbers.push(rowNumber);
  }

  rowNumbers.sort((a, b) => a - b);
  return { rowNumbers, rowsByNumber, colCount, truncatedRows };
}

/** 解析 .xlsx Buffer 为工作表列表。 */
export function parseXlsxBuffer(buffer) {
  const zip = readZipIndex(buffer);
  if (!zip.entries.has('xl/workbook.xml')) {
    throw new InspectError('XLSX 缺少 xl/workbook.xml，不是有效的 Excel 工作簿', 'E_BAD_XLSX');
  }
  const sharedStrings = zip.entries.has('xl/sharedStrings.xml')
    ? parseSharedStrings(readZipEntryText(buffer, zip, 'xl/sharedStrings.xml'))
    : [];
  const rels = zip.entries.has('xl/_rels/workbook.xml.rels')
    ? parseRels(readZipEntryText(buffer, zip, 'xl/_rels/workbook.xml.rels'))
    : new Map();
  const workbookXml = readZipEntryText(buffer, zip, 'xl/workbook.xml');

  const sheets = [];
  for (const sheetBlock of scanXmlBlocks(workbookXml, ['sheet'])) {
    const index = sheets.length + 1;
    const name = getAttr(sheetBlock.attrs, 'name') ?? `Sheet${index}`;
    const relId = getAttr(sheetBlock.attrs, 'r:id') ?? getAttr(sheetBlock.attrs, 'id');
    let entryPath = resolveXlsxTarget(rels.get(relId), index);
    if (!zip.entries.has(entryPath)) {
      const alt = `xl/worksheets/sheet${index}.xml`;
      if (zip.entries.has(alt)) entryPath = alt;
      else throw new InspectError(`XLSX 缺少工作表数据文件: ${entryPath}`, 'E_BAD_XLSX');
    }
    const parsed = parseWorksheet(readZipEntryText(buffer, zip, entryPath), sharedStrings);
    sheets.push({ index, name, entryPath, ...parsed, rowCount: parsed.rowNumbers.length });
  }
  if (sheets.length === 0) {
    throw new InspectError('XLSX 未包含任何工作表', 'E_BAD_XLSX');
  }
  return { sheets };
}

/* -------------------------------------------------------------------------- */
/* PPTX                                                                        */
/* -------------------------------------------------------------------------- */

function extractDrawingParagraphs(inner) {
  const lines = [];
  for (const p of scanXmlBlocks(inner, ['a:p'])) {
    const re = /<(a:t|a:br|a:tab)(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/g;
    let text = '';
    let m;
    while ((m = re.exec(p.inner)) !== null) {
      if (m[1] === 'a:tab') text += '\t';
      else if (m[1] === 'a:br') text += '\n';
      else text += decodeXmlEntities(stripXmlTags(m[3] ?? ''));
    }
    for (const piece of text.split('\n')) {
      const t = piece.replace(/\s+/g, ' ').trim();
      if (t) lines.push(t);
    }
  }
  return lines;
}

/** 解析 .pptx Buffer 为幻灯片列表（按 slideN.xml 自然数值排序）。 */
export function parsePptxBuffer(buffer) {
  const zip = readZipIndex(buffer);
  const slideEntries = zip.list
    .map((entry) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.path);
      return m ? { entry, order: Number(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);

  if (slideEntries.length === 0) {
    throw new InspectError('PPTX 未找到任何幻灯片（ppt/slides/slideN.xml）', 'E_BAD_PPTX');
  }

  const slides = [];
  for (let i = 0; i < slideEntries.length; i += 1) {
    const xml = readZipEntryText(buffer, zip, slideEntries[i].entry.path);
    const lines = [];
    let title = '';
    for (const sp of scanXmlBlocks(xml, ['p:sp'])) {
      const ph = scanXmlBlocks(sp.inner, ['p:ph'])[0];
      const phType = ph ? (getAttr(ph.attrs, 'type') ?? 'body') : '';
      const spLines = extractDrawingParagraphs(sp.inner);
      if (!spLines.length) continue;
      if (!title && (phType === 'title' || phType === 'ctrTitle')) title = spLines[0];
      for (const line of spLines) if (!lines.includes(line)) lines.push(line);
    }
    slides.push({
      slideIndex: i + 1,
      title: title || lines[0] || '',
      lines,
    });
  }
  return { slides };
}

/* -------------------------------------------------------------------------- */
/* 文本类文件（CSV/TSV/TXT/MD/JSON/LOG）                                        */
/* -------------------------------------------------------------------------- */

/**
 * 无 BOM 文本的编码判定：先严格 UTF-8 探测，失败再降级 GB18030。
 * TextDecoder 的 stream 模式会忽略尾部被截断的半个字符，因此按 64KB 采样不会误判。
 */
function classifyLegacyEncoding(head) {
  const canDecode = (label) => {
    try {
      new TextDecoder(label, { fatal: true }).decode(head, { stream: true });
      return true;
    } catch {
      return false;
    }
  };
  if (canDecode('utf-8')) {
    return { encoding: 'utf-8', decoderLabel: 'utf-8', hint: '无 BOM，按 UTF-8 解码' };
  }
  if (canDecode('gb18030')) {
    return {
      encoding: 'gb18030',
      decoderLabel: 'gb18030',
      hint: '检测到非法 UTF-8 字节序列，已自动降级为 GB18030（兼容 GBK/GB2312）解码',
    };
  }
  return {
    encoding: 'unknown',
    decoderLabel: 'utf-8',
    hint: '无法识别编码（既非 UTF-8 也非 GB18030），已按 UTF-8 容错解码，中文可能显示为乱码，建议先转码',
  };
}

/** 读取文件头部字节，推断编码提示与 TextDecoder 用的编码标签。 */
export function detectEncodingHint(filePath) {
  const fd = fs.openSync(filePath, 'r');
  let head;
  try {
    head = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    head = head.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return { encoding: 'utf-8-bom', decoderLabel: 'utf-8', hint: '检测到 UTF-8 BOM' };
  }
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    return { encoding: 'utf-16le', decoderLabel: 'utf-16le', hint: '检测到 UTF-16LE BOM' };
  }
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    return { encoding: 'utf-16be', decoderLabel: 'utf-16be', hint: '检测到 UTF-16BE BOM' };
  }
  if (head.includes(0)) {
    return { encoding: 'binary', decoderLabel: 'utf-8', hint: '疑似二进制内容，非纯文本' };
  }
  return classifyLegacyEncoding(head);
}

/**
 * 逐行异步生成器：按探测到的编码流式解码。
 * 注意 Node 的 ReadStream/readline 不认识 gb18030（setEncoding 会抛 Unknown encoding），
 * 因此这里统一走 TextDecoder 解码再手动切行。
 */
async function* iterateLines(filePath, decoderLabel) {
  const decoder = new TextDecoder(decoderLabel, { fatal: false });
  const stream = fs.createReadStream(filePath);
  let pending = '';
  try {
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      let idx = pending.indexOf('\n');
      while (idx !== -1) {
        let line = pending.slice(0, idx);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        yield line;
        pending = pending.slice(idx + 1);
        idx = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    if (pending.length > 0) {
      let line = pending;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > 0) yield line;
    }
  } finally {
    stream.destroy();
  }
}

/** 流式扫描文本文件：统计总行数并抓取前 N 行预览，不整体读入内存。 */
async function scanTextFile(filePath, encoding, previewLines = 5) {
  let lineCount = 0;
  const preview = [];
  for await (const line of iterateLines(filePath, encoding.decoderLabel)) {
    lineCount += 1;
    if (preview.length < previewLines) preview.push(truncateText(line, MAX_PREVIEW_CHARS));
  }
  return { lineCount, preview };
}

/** 流式读取 [start, end] 行（1-based 闭区间），同时返回全文件总行数。 */
async function readTextLines(filePath, encoding, start, end, maxChars) {
  const parts = [];
  let used = 0;
  let lineNo = 0;
  let lastLine = start - 1;
  let truncated = false;
  for await (const line of iterateLines(filePath, encoding.decoderLabel)) {
    lineNo += 1;
    if (lineNo < start) continue;
    if (lineNo <= end) {
      const piece = `[${lineNo}] ${line}`;
      const cost = piece.length + 1;
      if (used + cost > maxChars) {
        if (parts.length === 0) {
          parts.push(piece.slice(0, maxChars));
          lastLine = lineNo;
        }
        truncated = true;
        // 继续读以统计总行数，但不再收集内容
        continue;
      }
      parts.push(piece);
      used += cost;
      lastLine = lineNo;
    }
  }
  return {
    content: parts.join('\n'),
    totalCount: lineNo,
    lastIndex: Math.max(start - 1, lastLine),
    truncated,
  };
}

async function searchTextFile(filePath, encoding, query, { ignoreCase, limit }) {
  const needle = ignoreCase ? query.toLowerCase() : query;
  const matches = [];
  let total = 0;
  let lineNo = 0;
  for await (const line of iterateLines(filePath, encoding.decoderLabel)) {
    lineNo += 1;
    const hay = ignoreCase ? line.toLowerCase() : line;
    const at = hay.indexOf(needle);
    if (at === -1) continue;
    total += 1;
    if (matches.length < limit) {
      matches.push({ anchor: `line[${lineNo}]`, line: lineNo, snippet: makeSnippet(line, at, query.length) });
    }
  }
  return { matches, totalMatches: total, lineCount: lineNo };
}

/* -------------------------------------------------------------------------- */
/* 搜索工具                                                                    */
/* -------------------------------------------------------------------------- */

function makeSnippet(text, matchIndex, matchLength, radius = 60) {
  const s = String(text ?? '');
  const from = Math.max(0, matchIndex - radius);
  const to = Math.min(s.length, matchIndex + matchLength + radius);
  const body = s.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < s.length ? '…' : ''}`;
}

function searchInItems(items, query, { ignoreCase, limit }) {
  const needle = ignoreCase ? query.toLowerCase() : query;
  const matches = [];
  let total = 0;
  for (const item of items) {
    const hay = ignoreCase ? item.text.toLowerCase() : item.text;
    const at = hay.indexOf(needle);
    if (at === -1) continue;
    total += 1;
    if (matches.length < limit) {
      matches.push({ anchor: item.anchor, snippet: makeSnippet(item.text, at, query.length) });
    }
  }
  return { matches, totalMatches: total };
}

/* -------------------------------------------------------------------------- */
/* 渲染工具                                                                    */
/* -------------------------------------------------------------------------- */

function escapeMdCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
}

function renderMarkdownTable(rows) {
  if (!rows.length) return '(空表)';
  const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
  if (width === 0) return '(空表)';
  const norm = rows.map((r) => {
    const out = r.map(escapeMdCell);
    while (out.length < width) out.push('');
    return out;
  });
  const lines = [];
  lines.push(`| ${norm[0].join(' | ')} |`);
  lines.push(`| ${new Array(width).fill('---').join(' | ')} |`);
  for (let i = 1; i < norm.length; i += 1) lines.push(`| ${norm[i].join(' | ')} |`);
  return lines.join('\n');
}

/** 在 maxChars 预算内贪心拼接条目，返回最后纳入的序号与截断标记。 */
function renderChunk(entries, maxChars) {
  const parts = [];
  let used = 0;
  let lastIndex = null;
  let truncated = false;
  for (const entry of entries) {
    const piece = entry.text;
    const cost = piece.length + 1;
    if (used + cost > maxChars) {
      if (parts.length === 0) {
        parts.push(piece.slice(0, Math.max(0, maxChars)));
        lastIndex = entry.index;
      }
      truncated = true;
      break;
    }
    parts.push(piece);
    used += cost;
    lastIndex = entry.index;
  }
  return { content: parts.join('\n'), lastIndex, truncated };
}

/* -------------------------------------------------------------------------- */
/* summary                                                                     */
/* -------------------------------------------------------------------------- */

/** 生成紧凑摘要对象（目标 < 4KB）。 */
export async function summarizeFile(filePath, options = {}) {
  const stat = assertReadableFile(filePath);
  const format = detectFormat(filePath);
  const base = {
    file: path.basename(filePath),
    format,
    size: stat.size,
    sizeHuman: formatSize(stat.size),
  };

  if (format === 'docx') {
    const { paragraphs, tables } = parseDocxBuffer(fs.readFileSync(filePath));
    const headings = paragraphs
      .filter((p) => p.headingLevel > 0 && p.text)
      .slice(0, MAX_HEADINGS_IN_SUMMARY)
      .map((p) => ({ index: p.index, level: p.headingLevel, text: truncateText(p.text, 80) }));
    const preview = paragraphs
      .filter((p) => p.text)
      .slice(0, 3)
      .map((p) => truncateText(p.text, MAX_PREVIEW_CHARS));
    const tableBrief = tables.slice(0, 20).map((t) => ({
      index: t.index,
      rowCount: t.rowCount,
      colCount: t.colCount,
    }));
    return {
      ...base,
      paragraphCount: paragraphs.length,
      nonEmptyParagraphCount: paragraphs.filter((p) => p.text).length,
      tableCount: tables.length,
      headings,
      tables: tableBrief,
      preview,
      next: 'read <file> --paragraphs 1-40 / --tables 1-2',
    };
  }

  if (format === 'xlsx') {
    const { sheets } = parseXlsxBuffer(fs.readFileSync(filePath));
    const list = sheets.slice(0, MAX_SHEETS_IN_SUMMARY).map((s) => {
      const headerRow = s.rowNumbers.length ? s.rowsByNumber.get(s.rowNumbers[0]) ?? [] : [];
      return {
        index: s.index,
        name: s.name,
        rowCount: s.rowCount,
        colCount: s.colCount,
        header: headerRow.slice(0, 20).map((c) => truncateText(c, 40)),
        ...(s.truncatedRows ? { truncatedRows: true } : {}),
      };
    });
    return {
      ...base,
      sheetCount: sheets.length,
      sheets: list,
      next: 'read <file> --sheet 1 --rows 1-20 [--format json]',
    };
  }

  if (format === 'pptx') {
    const { slides } = parsePptxBuffer(fs.readFileSync(filePath));
    const preview = slides.slice(0, MAX_SLIDES_IN_SUMMARY).map((s) => ({
      slideIndex: s.slideIndex,
      title: truncateText(s.title, 80),
      lineCount: s.lines.length,
    }));
    return {
      ...base,
      slideCount: slides.length,
      slides: preview,
      next: 'read <file> --slides 1-5',
    };
  }

  const encoding = detectEncodingHint(filePath);
  const { lineCount, preview } = await scanTextFile(filePath, encoding, 5);
  const result = {
    ...base,
    encoding: encoding.encoding,
    encodingHint: encoding.hint,
    lineCount,
    preview,
    next: 'read <file> --lines 1-50',
  };
  if (format === 'csv' || format === 'tsv') {
    const delimiter = format === 'tsv' ? '\t' : ',';
    result.delimiter = format === 'tsv' ? 'TAB' : ',';
    result.firstRowColumns = preview.length ? preview[0].split(delimiter).length : 0;
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* read                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 按需切片读取。
 *
 * options: { maxChars, paragraphs, tables, sheet, rows, slides, lines, format }
 * 返回 { truncated, totalCount, range, content, ... }
 */
export async function readSlice(filePath, options = {}) {
  const stat = assertReadableFile(filePath);
  const format = detectFormat(filePath);
  const maxChars = Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0
    ? Number(options.maxChars)
    : DEFAULT_MAX_CHARS;

  if (format === 'docx') {
    const { paragraphs, tables } = parseDocxBuffer(fs.readFileSync(filePath));
    if (options.tables !== undefined) {
      const range = parseRangeSpec(options.tables, tables.length, '表格');
      if (range.empty || range.outOfRange) {
        return {
          truncated: false,
          totalCount: tables.length,
          range: { start: range.start, end: range.end, requested: String(options.tables), unit: 'table' },
          content: '',
          note: `表格区间超出范围，共 ${tables.length} 个表格`,
        };
      }
      const entries = [];
      for (let i = range.start; i <= range.end; i += 1) {
        const t = tables[i - 1];
        entries.push({ index: i, text: `### 表格 ${t.index}（${t.rowCount} 行 × ${t.colCount} 列）\n${renderMarkdownTable(t.rows)}` });
      }
      const chunk = renderChunk(entries, maxChars);
      return {
        truncated: chunk.truncated,
        totalCount: tables.length,
        range: { start: range.start, end: chunk.lastIndex ?? range.start, requested: String(options.tables), unit: 'table' },
        content: chunk.content,
      };
    }

    const spec = options.paragraphs ?? '1-40';
    const range = parseRangeSpec(spec, paragraphs.length, '段落');
    if (range.empty || range.outOfRange) {
      return {
        truncated: false,
        totalCount: paragraphs.length,
        range: { start: range.start, end: range.end, requested: String(spec), unit: 'paragraph' },
        content: '',
        note: `段落区间超出范围，共 ${paragraphs.length} 段`,
      };
    }
    const entries = [];
    for (let i = range.start; i <= range.end; i += 1) {
      const p = paragraphs[i - 1];
      const tag = p.headingLevel > 0 ? `${'#'.repeat(Math.min(p.headingLevel, 6))} ` : '';
      entries.push({ index: i, text: `[${i}] ${tag}${p.text}` });
    }
    const chunk = renderChunk(entries, maxChars);
    return {
      truncated: chunk.truncated,
      totalCount: paragraphs.length,
      range: { start: range.start, end: chunk.lastIndex ?? range.start, requested: String(spec), unit: 'paragraph' },
      content: chunk.content,
    };
  }

  if (format === 'xlsx') {
    const { sheets } = parseXlsxBuffer(fs.readFileSync(filePath));
    const sheetSpec = options.sheet ?? '1';
    let sheet;
    if (/^\d+$/.test(String(sheetSpec))) {
      const idx = Number(sheetSpec);
      sheet = sheets.find((s) => s.index === idx);
    } else {
      sheet = sheets.find((s) => s.name === String(sheetSpec))
        ?? sheets.find((s) => s.name.toLowerCase() === String(sheetSpec).toLowerCase());
    }
    if (!sheet) {
      throw new InspectError(
        `未找到工作表 "${sheetSpec}"，可用工作表：${sheets.map((s) => `${s.index}:${s.name}`).join('、')}`,
        'E_SHEET_NOT_FOUND',
      );
    }
    const spec = options.rows ?? '1-20';
    const minRow = sheet.rowNumbers.length ? sheet.rowNumbers[0] : 1;
    const maxRow = sheet.rowNumbers.length ? sheet.rowNumbers[sheet.rowNumbers.length - 1] : 0;
    const range = parseRangeSpec(spec, maxRow, '行');
    const headerRow = sheet.rowNumbers.length ? sheet.rowsByNumber.get(sheet.rowNumbers[0]) ?? [] : [];
    const outFormat = String(options.format ?? 'md').toLowerCase() === 'json' ? 'json' : 'md';

    const picked = sheet.rowNumbers.filter((n) => n >= range.start && n <= range.end);
    if (!picked.length) {
      return {
        truncated: false,
        totalCount: sheet.rowCount,
        range: { start: range.start, end: range.end, requested: String(spec), unit: 'row' },
        content: outFormat === 'json' ? '[]' : '(该区间无数据行)',
        sheet: { index: sheet.index, name: sheet.name },
        note: `工作表 "${sheet.name}" 数据行范围 ${minRow}-${maxRow}，共 ${sheet.rowCount} 行`,
      };
    }

    if (outFormat === 'json') {
      const objects = picked.map((n) => {
        const cells = sheet.rowsByNumber.get(n) ?? [];
        const obj = { _row: n };
        const width = Math.max(headerRow.length, cells.length);
        for (let c = 0; c < width; c += 1) {
          const key = headerRow[c] || `col${c + 1}`;
          obj[key] = cells[c] ?? '';
        }
        return JSON.stringify(obj);
      });
      const chosen = [];
      let used = 0;
      let truncated = false;
      for (let i = 0; i < objects.length; i += 1) {
        const piece = objects[i];
        const cost = piece.length + 2;
        if (used + cost > maxChars) {
          truncated = true;
          break;
        }
        chosen.push(piece);
        used += cost;
      }
      const endRow = chosen.length ? picked[chosen.length - 1] : picked[0];
      return {
        truncated: truncated || chosen.length < objects.length,
        totalCount: sheet.rowCount,
        range: { start: picked[0], end: endRow, requested: String(spec), unit: 'row' },
        content: `[\n${chosen.join(',\n')}\n]`,
        sheet: { index: sheet.index, name: sheet.name },
      };
    }

    const width = Math.max(headerRow.length, ...picked.map((n) => (sheet.rowsByNumber.get(n) ?? []).length));
    const matrix = picked.map((n) => {
      const cells = sheet.rowsByNumber.get(n) ?? [];
      const out = [];
      for (let cc = 0; cc < width; cc += 1) out.push(cells[cc] ?? '');
      return out;
    });
    const entries = picked.map((n, i) => ({
      index: n,
      text: `${n}: ${matrix[i].map(escapeMdCell).join(' | ')}`,
    }));
    const chunk = renderChunk(entries, maxChars);
    const endRow = chunk.lastIndex ?? picked[0];
    const included = picked.filter((n) => n <= endRow);
    const header = headerRow.length ? headerRow : (sheet.rowsByNumber.get(included[0]) ?? []);
    const tableRows = [header, ...included.map((n) => sheet.rowsByNumber.get(n) ?? [])];
    return {
      truncated: chunk.truncated,
      totalCount: sheet.rowCount,
      range: { start: picked[0], end: endRow, requested: String(spec), unit: 'row' },
      content: `### 工作表 ${sheet.index}: ${sheet.name}（共 ${sheet.rowCount} 行，本次行号 ${picked[0]}-${endRow}）\n${renderMarkdownTable(tableRows)}`,
      sheet: { index: sheet.index, name: sheet.name },
    };
  }

  if (format === 'pptx') {
    const { slides } = parsePptxBuffer(fs.readFileSync(filePath));
    const spec = options.slides ?? '1-5';
    const range = parseRangeSpec(spec, slides.length, '幻灯片');
    if (range.empty || range.outOfRange) {
      return {
        truncated: false,
        totalCount: slides.length,
        range: { start: range.start, end: range.end, requested: String(spec), unit: 'slide' },
        content: '',
        note: `幻灯片区间超出范围，共 ${slides.length} 页`,
      };
    }
    const entries = [];
    for (let i = range.start; i <= range.end; i += 1) {
      const s = slides[i - 1];
      const bullets = s.lines.filter((l) => l !== s.title).map((l) => `- ${l}`);
      entries.push({
        index: i,
        text: `## 第 ${s.slideIndex} 页${s.title ? `: ${s.title}` : ''}\n${bullets.join('\n') || '(无正文)'}`,
      });
    }
    const chunk = renderChunk(entries, maxChars);
    return {
      truncated: chunk.truncated,
      totalCount: slides.length,
      range: { start: range.start, end: chunk.lastIndex ?? range.start, requested: String(spec), unit: 'slide' },
      content: chunk.content,
    };
  }

  const encoding = detectEncodingHint(filePath);
  const spec = options.lines ?? '1-50';
  const rough = parseRangeSpec(spec, Number.MAX_SAFE_INTEGER, '行');
  const res = await readTextLines(filePath, encoding, rough.start, rough.end, maxChars);
  return {
    truncated: res.truncated,
    totalCount: res.totalCount,
    range: { start: rough.start, end: res.lastIndex, requested: String(spec), unit: 'line' },
    content: res.content,
    encoding: encoding.encoding,
    size: stat.size,
  };
}

/* -------------------------------------------------------------------------- */
/* search                                                                      */
/* -------------------------------------------------------------------------- */

/** 关键词定位，返回锚点 + 上下文片段。 */
export async function searchFile(filePath, options = {}) {
  assertReadableFile(filePath);
  const format = detectFormat(filePath);
  const query = String(options.query ?? '');
  if (!query) throw new InspectError('search 需要 --query <关键词>', 'E_MISSING_QUERY');
  const ignoreCase = Boolean(options.ignoreCase);
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
    ? Number(options.limit)
    : DEFAULT_SEARCH_LIMIT;

  const result = { file: path.basename(filePath), format, query, ignoreCase, limit };

  if (format === 'docx') {
    const { paragraphs, tables } = parseDocxBuffer(fs.readFileSync(filePath));
    const items = [];
    for (const p of paragraphs) {
      if (p.text) items.push({ anchor: `paragraph[${p.index}]`, text: p.text });
    }
    for (const t of tables) {
      t.rows.forEach((row, r) => {
        row.forEach((cell, c) => {
          if (cell) items.push({ anchor: `table[${t.index}].r${r + 1}.c${c + 1}`, text: cell });
        });
      });
    }
    return { ...result, ...searchInItems(items, query, { ignoreCase, limit }) };
  }

  if (format === 'xlsx') {
    const { sheets } = parseXlsxBuffer(fs.readFileSync(filePath));
    const items = [];
    for (const s of sheets) {
      for (const rowNumber of s.rowNumbers) {
        const cells = s.rowsByNumber.get(rowNumber) ?? [];
        cells.forEach((cell, c) => {
          if (cell) items.push({ anchor: `sheet[${s.name}].row[${rowNumber}].col[${c + 1}]`, text: cell });
        });
      }
    }
    return { ...result, ...searchInItems(items, query, { ignoreCase, limit }) };
  }

  if (format === 'pptx') {
    const { slides } = parsePptxBuffer(fs.readFileSync(filePath));
    const items = [];
    for (const s of slides) {
      for (const line of s.lines) {
        items.push({ anchor: `slide[${s.slideIndex}]`, text: line });
      }
    }
    return { ...result, ...searchInItems(items, query, { ignoreCase, limit }) };
  }

  const encoding = detectEncodingHint(filePath);
  const res = await searchTextFile(filePath, encoding, query, { ignoreCase, limit });
  return { ...result, ...res, encoding: encoding.encoding, encodingHint: encoding.hint };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

export const HELP_TEXT = `file-inspector / inspect-office —— 零依赖 Office 与大文本渐进切片读取器

用法:
  node inspect-office.mjs summary <file>
  node inspect-office.mjs read    <file> [切片选项] [--max-chars N]
  node inspect-office.mjs search  <file> --query <关键词> [--limit 20] [--ignore-case]
  node inspect-office.mjs --help

支持格式: .docx .xlsx .pptx .csv .tsv .txt .md .json .log .err .out .ini .cfg .conf .yml .yaml .xml .toml .properties

切片选项:
  --paragraphs <start-end>   DOCX 段落切片（1-based，如 1-40），默认 1-40
  --tables <start-end>       DOCX 表格切片（1-based，输出 Markdown 表格）
  --sheet <名称|序号>        XLSX 工作表（名称或 1-based 序号），默认 1
  --rows <start-end>         XLSX 行切片（1-based Excel 行号），默认 1-20
  --format <md|json>         XLSX 输出格式，默认 md
  --slides <start-end>       PPTX 幻灯片切片（1-based），默认 1-5
  --lines <start-end>        文本/CSV 行切片（1-based），默认 1-50
  --max-chars <N>            单次返回内容字符上限，默认 ${DEFAULT_MAX_CHARS}
  --limit <N>                search 返回的最大命中数，默认 ${DEFAULT_SEARCH_LIMIT}
  --ignore-case              search 忽略大小写

示例:
  node inspect-office.mjs summary ./report.docx
  node inspect-office.mjs read ./report.docx --paragraphs 20-60 --max-chars 8000
  node inspect-office.mjs read ./data.xlsx --sheet 销售 --rows 1-30 --format json
  node inspect-office.mjs read ./deck.pptx --slides 3-5
  node inspect-office.mjs read ./big.log --lines 1000-1050
  node inspect-office.mjs search ./report.docx --query 验收 --ignore-case --limit 10

说明:
  - 全流程纯 Node 内置模块，不依赖任何外部包或 Python。
  - 报错以结构化 JSON 输出到 stderr 并返回非 0 退出码。
`;

/** 解析 argv（支持 `--key value` 与 `--key=value`）。 */
export function parseArgv(argv) {
  const positional = [];
  const flags = {};
  const booleanFlags = new Set(['ignore-case', 'help', 'version']);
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
    let key;
    let value;
    if (eq > 2) {
      key = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
        continue;
      }
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new InspectError(`选项 --${key} 缺少参数值`, 'E_BAD_ARGS');
      }
      i += 1;
    }
    flags[key] = value;
  }
  return { positional, flags };
}

function toNumber(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new InspectError(`选项 --${name} 需要正整数，收到 "${value}"`, 'E_BAD_ARGS');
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
    if (flags.help || positional.length === 0) {
      stdout(`${HELP_TEXT}\n`);
      return flags.help ? 0 : 1;
    }
    const [command, file] = positional;
    if (!file) throw new InspectError(`命令 ${command} 需要指定文件路径`, 'E_MISSING_FILE');

    let payload;
    if (command === 'summary') {
      payload = await summarizeFile(file);
    } else if (command === 'read') {
      payload = await readSlice(file, {
        maxChars: toNumber(flags['max-chars'], 'max-chars'),
        paragraphs: flags.paragraphs,
        tables: flags.tables,
        sheet: flags.sheet,
        rows: flags.rows,
        slides: flags.slides,
        lines: flags.lines,
        format: flags.format,
      });
    } else if (command === 'search') {
      payload = await searchFile(file, {
        query: flags.query,
        limit: toNumber(flags.limit, 'limit'),
        ignoreCase: Boolean(flags['ignore-case']),
      });
    } else {
      throw new InspectError(`未知命令 "${command}"，可用命令：summary / read / search`, 'E_UNKNOWN_COMMAND');
    }
    stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  } catch (error) {
    const isKnown = error instanceof InspectError;
    stderr(`${JSON.stringify({
      error: {
        code: isKnown ? error.code : 'E_INTERNAL',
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
