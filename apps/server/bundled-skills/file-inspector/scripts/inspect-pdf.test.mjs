/**
 * file-inspector / Wave 1C —— inspect-pdf 单测
 *
 * 所有测试 PDF 均在用例内用纯 Node 代码现场拼装（含正确的 xref 表与对象偏移），
 * 覆盖：未压缩文本页 + FlateDecode 压缩文本页 + Info 元数据（含 UTF-16BE hex 串）
 * + 多页大纲 + 多页搜索命中 + 假加密 PDF + 损坏头/损坏体 PDF + 扫描版（无文本）PDF。
 * 测试跨 Windows / Linux，临时文件一律落在 os.tmpdir()。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  inspectPdfSummary,
  readPdfPages,
  searchPdfText,
  parsePageRanges,
  formatPageRange,
  parseArgv,
  runCli,
  loadPdfJs,
  InspectError,
} from './inspect-pdf.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'inspect-pdf.mjs');

/* -------------------------------------------------------------------------- */
/* 测试夹具：最小 PDF 打包器                                                    */
/* -------------------------------------------------------------------------- */

function escapePdfLiteral(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * 拼装一个合法 PDF（带正确 xref）。
 * @param {object} spec
 * @param {{content: string, compress?: boolean}[]} spec.pages
 * @param {Record<string, string|{hex: string}>} [spec.info] 值为 `{hex}` 时按 hex 字符串写入
 * @param {{title: string, page: number}[]} [spec.outline] page 为 1-based
 * @param {boolean} [spec.encrypt] 写入假 /Encrypt 标记
 */
function buildPdf(spec) {
  const pages = spec.pages ?? [];
  const info = spec.info ?? null;
  const outline = spec.outline ?? [];
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogNum = addObj(''); // 1
  const pagesNum = addObj(''); // 2
  const fontNum = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pageNums = pages.map(() => addObj(''));
  const contentNums = pages.map((page) => {
    const raw = Buffer.from(page.content, 'latin1');
    if (page.compress) {
      const comp = zlib.deflateSync(raw);
      return addObj(
        `<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n${comp.toString('latin1')}\nendstream`,
      );
    }
    return addObj(`<< /Length ${raw.length} >>\nstream\n${page.content}\nendstream`);
  });

  let infoNum = null;
  if (info) {
    const parts = [];
    for (const [key, value] of Object.entries(info)) {
      if (value && typeof value === 'object' && typeof value.hex === 'string') {
        parts.push(`/${key} <${value.hex}>`);
      } else {
        parts.push(`/${key} (${escapePdfLiteral(value)})`);
      }
    }
    infoNum = addObj(`<< ${parts.join(' ')} >>`);
  }

  let outlineRootNum = null;
  if (outline.length > 0) {
    outlineRootNum = addObj('');
    const itemNums = outline.map(() => addObj(''));
    outline.forEach((item, idx) => {
      const pageObjNum = pageNums[item.page - 1] ?? pageNums[0];
      const parts = [
        `/Title (${escapePdfLiteral(item.title)})`,
        `/Parent ${outlineRootNum} 0 R`,
        `/Dest [${pageObjNum} 0 R /XYZ 0 792 0]`,
      ];
      if (idx + 1 < itemNums.length) parts.push(`/Next ${itemNums[idx + 1]} 0 R`);
      if (idx > 0) parts.push(`/Prev ${itemNums[idx - 1]} 0 R`);
      objects[itemNums[idx] - 1] = `<< ${parts.join(' ')} >>`;
    });
    objects[outlineRootNum - 1] = `<< /Type /Outlines /First ${itemNums[0]} 0 R `
      + `/Last ${itemNums[itemNums.length - 1]} 0 R /Count ${itemNums.length} >>`;
  }

  if (spec.encrypt) {
    addObj('<< /Filter /Standard /V 1 /R 2 /O (owner) /U (user) /P -1 >>');
  }

  objects[pagesNum - 1] = `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] `
    + `/Count ${pageNums.length} >>`;
  pageNums.forEach((num, idx) => {
    objects[num - 1] = '<< /Type /Page '
      + `/Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] `
      + `/Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNums[idx]} 0 R >>`;
  });
  objects[catalogNum - 1] = `<< /Type /Catalog /Pages ${pagesNum} 0 R`
    + `${outlineRootNum ? ` /Outlines ${outlineRootNum} 0 R` : ''} >>`;

  // 序列化为 Buffer（latin1 保证二进制流按字节原样写出）
  const chunks = [];
  let offset = 0;
  const push = (str) => {
    const buf = Buffer.from(str, 'latin1');
    chunks.push(buf);
    offset += buf.length;
  };

  push('%PDF-1.7\n');
  const offsets = [];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(offset);
    push(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  push(xref);

  push('trailer\n');
  push(`<< /Size ${objects.length + 1} /Root ${catalogNum} 0 R`
    + `${infoNum ? ` /Info ${infoNum} 0 R` : ''}`
    + `${spec.encrypt ? ' /Encrypt 99 0 R' : ''} >>\n`);
  push(`startxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks);
}

/** 生成带正确页面内容流的 BT...ET 文本块。 */
function textBlock(lines) {
  const body = lines.map((line, idx) => {
    if (idx === 0) return `72 720 Td (${escapePdfLiteral(line)}) Tj`;
    return `0 -14 Td (${escapePdfLiteral(line)}) Tj`;
  }).join(' ');
  return `BT /F1 12 Tf ${body} ET`;
}

/* -------------------------------------------------------------------------- */
/* 测试夹具：主 PDF                                                            */
/* -------------------------------------------------------------------------- */

const PAGE1_TEXT = textBlock([
  'Quarterly Quality Report',
  'Acceptance criteria for widget line.',
  'MARKER alpha',
]);
const PAGE2_TEXT = textBlock([
  'Compressed Page Two Content',
  'Keyword Alpha gamma',
  'MARKER beta',
]);
const PAGE3_TEXT = `BT /F1 12 Tf 72 720 Td (Third Page ZEBRA marker) Tj (MARKER gamma via quote) ' ET`;
const PAGE4_TEXT = textBlock(['Fourth Page Appendix', 'MARKER delta']);

function mainPdfSpec() {
  return {
    pages: [
      { content: PAGE1_TEXT },
      { content: PAGE2_TEXT, compress: true },
      { content: PAGE3_TEXT },
      { content: PAGE4_TEXT },
    ],
    info: {
      Title: { hex: 'FEFF4E2D658768079898' }, // 中文标题（UTF-16BE BOM）
      Author: 'Alice Chen',
      Subject: 'Acceptance',
      Creator: 'Unit Test',
      Producer: 'Node PDF Builder',
    },
    outline: [
      { title: 'Chapter One', page: 1 },
      { title: 'Chapter Two', page: 2 },
      { title: 'Appendix', page: 4 },
    ],
  };
}

const MAIN_PDF = buildPdf(mainPdfSpec());
const ENCRYPTED_PDF = buildPdf({
  pages: [{ content: textBlock(['secret']) }],
  info: { Title: 'Locked' },
  encrypt: true,
});
const SCANNED_PDF = buildPdf({
  pages: [{ content: '' }, { content: '' }, { content: '' }],
  info: { Title: 'Scanned Manual' },
});
const CORRUPT_BODY_PDF = Buffer.from('%PDF-1.7\nthis file has no objects at all\n', 'latin1');

/* -------------------------------------------------------------------------- */
/* 临时目录工具                                                                */
/* -------------------------------------------------------------------------- */

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-pdf-'));
}

function writeTemp(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

function runCliProcess(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT_PATH, ...args],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
      },
    );
  });
}

/* -------------------------------------------------------------------------- */
/* parsePageRanges                                                             */
/* -------------------------------------------------------------------------- */

test('parsePageRanges: 单页 / 区间 / 组合 / 通配', () => {
  assert.deepEqual(parsePageRanges('3', 10).pages, [3]);
  assert.deepEqual(parsePageRanges('2-5', 10).pages, [2, 3, 4, 5]);
  assert.deepEqual(parsePageRanges('1,3,5-8', 10).pages, [1, 3, 5, 6, 7, 8]);
  assert.deepEqual(parsePageRanges('5-', 7).pages, [5, 6, 7]);
  assert.deepEqual(parsePageRanges('-3', 10).pages, [1, 2, 3]);
  assert.equal(parsePageRanges('1-2', 10).clamped, false);
  assert.equal(parsePageRanges('1-2', 10).note, null);
});

test('parsePageRanges: 倒序归一 + 去重 + 升序', () => {
  const reversed = parsePageRanges('5-3', 10);
  assert.deepEqual(reversed.pages, [3, 4, 5]);
  assert.equal(reversed.clamped, true);
  assert.match(reversed.note, /倒序/);

  const dedup = parsePageRanges('1-3,2-4,4', 10);
  assert.deepEqual(dedup.pages, [1, 2, 3, 4]);
});

test('parsePageRanges: 越界钳位并给出提示', () => {
  const over = parsePageRanges('10-20', 4);
  assert.deepEqual(over.pages, [4]);
  assert.equal(over.clamped, true);
  assert.match(over.note, /超出总页数 4/);

  const mixed = parsePageRanges('2-99', 5);
  assert.deepEqual(mixed.pages, [2, 3, 4, 5]);
  assert.equal(mixed.clamped, true);
});

test('parsePageRanges: 非法输入抛出 E_BAD_RANGE', () => {
  const bad = ['', '   ', 'abc', '1-abc', '0-2', '1,,3', '1-2-3', '3.5', '-'];
  for (const spec of bad) {
    assert.throws(
      () => parsePageRanges(spec, 10),
      (err) => err instanceof InspectError && err.code === 'E_BAD_RANGE',
      `应拒绝非法范围: ${JSON.stringify(spec)}`,
    );
  }
  assert.throws(() => parsePageRanges('1', 0), (err) => err.code === 'E_BAD_RANGE');
});

test('formatPageRange: 压缩页码数组为区间串', () => {
  assert.equal(formatPageRange([1, 2, 3]), '1-3');
  assert.equal(formatPageRange([1, 3, 5, 6, 7, 8]), '1,3,5-8');
  assert.equal(formatPageRange([7]), '7');
  assert.equal(formatPageRange([]), null);
});

/* -------------------------------------------------------------------------- */
/* summary                                                                     */
/* -------------------------------------------------------------------------- */

test('summary: 页数 / 元数据 / 大纲 / 前页预览 / 非扫描件', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await inspectPdfSummary(file);

  assert.equal(res.ok, true);
  assert.ok(['pdfjs', 'builtin-fallback'].includes(res.engine), `未知 engine: ${res.engine}`);
  assert.equal(res.pageCount, 4);
  assert.equal(res.encrypted, false);
  assert.equal(res.sizeBytes, MAIN_PDF.length);

  // Info 元数据（Title 为 UTF-16BE BOM hex 串）
  assert.equal(res.metadata.title, '中文标题');
  assert.equal(res.metadata.author, 'Alice Chen');
  assert.equal(res.metadata.subject, 'Acceptance');
  assert.equal(res.metadata.creator, 'Unit Test');
  assert.equal(res.metadata.producer, 'Node PDF Builder');

  // 大纲（含解析出的目标页码）
  assert.equal(res.outline.length, 3);
  assert.deepEqual(res.outline.map((o) => o.title), ['Chapter One', 'Chapter Two', 'Appendix']);
  assert.deepEqual(res.outline.map((o) => o.page), [1, 2, 4]);

  // 前 2 页预览
  assert.equal(res.samplePages.length, 2);
  assert.equal(res.samplePages[0].page, 1);
  assert.match(res.samplePages[0].preview, /Quarterly Quality Report/);
  assert.equal(res.samplePages[1].page, 2);
  assert.match(res.samplePages[1].preview, /Compressed Page Two Content/);
  assert.ok(res.samplePages.every((p) => p.charCount > 0));

  // 扫描件启发式
  assert.equal(res.scannedLikely, false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('summary: 无文本页的 PDF 判定为疑似扫描版并给出 OCR 提示', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'scanned.pdf', SCANNED_PDF);
  const res = await inspectPdfSummary(file);

  assert.equal(res.pageCount, 3);
  assert.equal(res.scannedLikely, true);
  assert.match(res.warning, /扫描版/);
  assert.match(res.warning, /OCR/);
  assert.equal(res.metadata.title, 'Scanned Manual');
  assert.ok(res.samplePages.every((p) => p.charCount === 0));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('summary: 降级引擎带 warning 说明，pdfjs 引擎则无该告警', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await inspectPdfSummary(file);
  if (res.engine === 'builtin-fallback') {
    assert.match(res.warning, /pdfjs-dist/);
    assert.match(res.warning, /降级/);
  } else {
    assert.equal(res.engine, 'pdfjs');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* read                                                                        */
/* -------------------------------------------------------------------------- */

test('read: 指定页区间读取，含 FlateDecode 压缩页文本', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await readPdfPages(file, { pages: '2-3' });

  assert.equal(res.ok, true);
  assert.equal(res.pageCount, 4);
  assert.deepEqual(res.requestedPages, [2, 3]);
  assert.equal(res.pages.length, 2);
  assert.equal(res.truncated, false);
  assert.equal(res.nextPages, null);

  const [p2, p3] = res.pages;
  assert.equal(p2.page, 2);
  assert.match(p2.text, /Compressed Page Two Content/);
  assert.match(p2.text, /Keyword Alpha gamma/);
  assert.equal(p2.charCount, p2.text.length);

  assert.equal(p3.page, 3);
  assert.match(p3.text, /Third Page ZEBRA marker/);
  // `'` 操作符（换行 + 显示字符串）应产生独立一行
  assert.match(p3.text, /MARKER gamma via quote/);

  assert.equal(res.totalChars, p2.charCount + p3.charCount);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: 组合页码 1,3-4 只返回命中的页', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await readPdfPages(file, { pages: '1,3-4' });

  assert.deepEqual(res.requestedPages, [1, 3, 4]);
  assert.deepEqual(res.pages.map((p) => p.page), [1, 3, 4]);
  assert.match(res.pages[0].text, /Quarterly Quality Report/);
  assert.match(res.pages[2].text, /Fourth Page Appendix/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: --max-chars 截断保护，返回 truncated 与 nextPages 建议', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);

  const tight = await readPdfPages(file, { pages: '1-4', maxChars: 50 });
  assert.equal(tight.truncated, true);
  assert.equal(tight.totalChars, 50);
  assert.equal(tight.pages.length, 1);
  assert.equal(tight.pages[0].charCount, 50);
  assert.equal(tight.nextPages, '1-4');

  // 第 1 页完整返回（74 字），剩余 6 字给第 2 页 → nextPages 从第 2 页开始
  const mid = await readPdfPages(file, { pages: '1-4', maxChars: 80 });
  assert.equal(mid.truncated, true);
  assert.equal(mid.pages.length, 2);
  assert.equal(mid.totalChars, 80);
  assert.equal(mid.nextPages, '2-4');

  // 不截断时 nextPages 为 null
  const full = await readPdfPages(file, { pages: '1-4', maxChars: 100000 });
  assert.equal(full.truncated, false);
  assert.equal(full.pages.length, 4);
  assert.equal(full.nextPages, null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: 越界页码自动钳位并附提示', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await readPdfPages(file, { pages: '3-99' });

  assert.deepEqual(res.requestedPages, [3, 4]);
  assert.equal(res.clamped, true);
  assert.match(res.rangeNote, /超出总页数 4/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: 默认页码为从第 1 页起的全部页', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await readPdfPages(file, {});
  assert.deepEqual(res.requestedPages, [1, 2, 3, 4]);
  assert.equal(res.maxChars, 12000);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* search                                                                      */
/* -------------------------------------------------------------------------- */

test('search: 普通关键词命中跨页', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await searchPdfText(file, { query: 'MARKER' });

  assert.equal(res.ok, true);
  assert.equal(res.query, 'MARKER');
  assert.equal(res.pageCount, 4);
  assert.equal(res.searchedPageCount, 4);
  assert.equal(res.totalMatches, 4);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.matches.map((m) => m.page), [1, 2, 3, 4]);
  assert.ok(res.matches.every((m) => typeof m.index === 'number'));
  assert.match(res.matches[0].snippet, /MARKER/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: 默认大小写敏感，--ignore-case 后命中', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);

  const sensitive = await searchPdfText(file, { query: 'zebra' });
  assert.equal(sensitive.totalMatches, 0);
  assert.equal(sensitive.matches.length, 0);

  const insensitive = await searchPdfText(file, { query: 'zebra', ignoreCase: true });
  assert.equal(insensitive.totalMatches, 1);
  assert.equal(insensitive.matches[0].page, 3);
  assert.match(insensitive.matches[0].snippet, /ZEBRA/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: 正则模式匹配', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await searchPdfText(file, { query: '(Alpha|ZEBRA)', regex: true });

  assert.equal(res.regex, true);
  assert.equal(res.totalMatches, 2);
  assert.deepEqual(res.matches.map((m) => m.page), [2, 3]);

  // 非正则模式下括号按字面量处理，不应命中
  const literal = await searchPdfText(file, { query: '(Alpha|ZEBRA)' });
  assert.equal(literal.totalMatches, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: --limit 截断并标记 truncated', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await searchPdfText(file, { query: 'MARKER', limit: 2 });

  assert.equal(res.limit, 2);
  assert.equal(res.matches.length, 2);
  assert.equal(res.totalMatches, 4);
  assert.equal(res.truncated, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: --pages 限定检索范围', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await searchPdfText(file, { query: 'MARKER', pages: '2-3' });

  assert.deepEqual(res.searchedPages, [2, 3]);
  assert.equal(res.searchedPageCount, 2);
  assert.equal(res.totalMatches, 2);
  assert.deepEqual(res.matches.map((m) => m.page), [2, 3]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: --context 控制片段长度', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const wide = await searchPdfText(file, { query: 'ZEBRA', context: 200 });
  const narrow = await searchPdfText(file, { query: 'ZEBRA', context: 0 });

  assert.ok(wide.matches[0].snippet.length > narrow.matches[0].snippet.length);
  assert.equal(narrow.matches[0].snippet, '…ZEBRA…');
  assert.equal(narrow.matches[0].length, 5);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 错误路径                                                                    */
/* -------------------------------------------------------------------------- */

test('错误路径: 文件不存在 → E_FILE_NOT_FOUND', async () => {
  const dir = makeTempDir();
  await assert.rejects(
    () => inspectPdfSummary(path.join(dir, 'missing.pdf')),
    (err) => err instanceof InspectError
      && err.code === 'E_FILE_NOT_FOUND'
      && /文件不存在/.test(err.message),
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('错误路径: 非 PDF 文件 → E_NOT_PDF', async () => {
  const dir = makeTempDir();
  const txt = writeTemp(dir, 'note.pdf', 'this is plain text, not a pdf');
  await assert.rejects(
    () => inspectPdfSummary(txt),
    (err) => err.code === 'E_NOT_PDF' && /%PDF-/.test(err.message),
  );
  const empty = writeTemp(dir, 'empty.pdf', '');
  await assert.rejects(() => inspectPdfSummary(empty), (err) => err.code === 'E_EMPTY_FILE');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('错误路径: 加密 PDF → E_PDF_ENCRYPTED 且提示明确', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'locked.pdf', ENCRYPTED_PDF);
  await assert.rejects(
    () => inspectPdfSummary(file),
    (err) => err.code === 'E_PDF_ENCRYPTED' && /加密/.test(err.message),
  );
  await assert.rejects(() => readPdfPages(file, { pages: '1' }), (err) => err.code === 'E_PDF_ENCRYPTED');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('错误路径: 损坏 PDF 体 → E_PDF_CORRUPT', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'corrupt.pdf', CORRUPT_BODY_PDF);
  await assert.rejects(
    () => inspectPdfSummary(file),
    (err) => err.code === 'E_PDF_CORRUPT' && /损坏/.test(err.message),
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('错误路径: search 缺 --query / 非法正则', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  await assert.rejects(
    () => searchPdfText(file, {}),
    (err) => err.code === 'E_MISSING_QUERY',
  );
  await assert.rejects(
    () => searchPdfText(file, { query: '(unclosed', regex: true }),
    (err) => err.code === 'E_BAD_REGEX',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('错误路径: 非法页码范围', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  await assert.rejects(
    () => readPdfPages(file, { pages: 'abc' }),
    (err) => err.code === 'E_BAD_RANGE',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* parseArgv / runCli（注入 IO）                                               */
/* -------------------------------------------------------------------------- */

test('parseArgv: 支持 --key value 与 --key=value，布尔开关不带值', () => {
  const parsed = parseArgv(['read', 'a.pdf', '--pages=1-3', '--max-chars', '500', '--ignore-case']);
  assert.deepEqual(parsed.positional, ['read', 'a.pdf']);
  assert.equal(parsed.flags.pages, '1-3');
  assert.equal(parsed.flags['max-chars'], '500');
  assert.equal(parsed.flags['ignore-case'], true);

  assert.throws(() => parseArgv(['read', 'a.pdf', '--pages']), (err) => err.code === 'E_BAD_ARGS');
});

test('runCli: 注入 IO 时不写真实进程流', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const out = [];
  const errs = [];
  const code = await runCli(['read', file, '--pages', '1-2'], {
    stdout: (s) => out.push(s),
    stderr: (s) => errs.push(s),
  });
  assert.equal(code, 0);
  assert.equal(errs.length, 0);
  const payload = JSON.parse(out.join(''));
  assert.equal(payload.pageCount, 4);
  assert.equal(payload.pages.length, 2);

  const out2 = [];
  const errs2 = [];
  const code2 = await runCli(['summary', path.join(dir, 'nope.pdf')], {
    stdout: (s) => out2.push(s),
    stderr: (s) => errs2.push(s),
  });
  assert.equal(code2, 1);
  assert.equal(out2.length, 0);
  const errJson = JSON.parse(errs2.join(''));
  assert.equal(errJson.ok, false);
  assert.equal(errJson.code, 'E_FILE_NOT_FOUND');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* CLI 子进程                                                                  */
/* -------------------------------------------------------------------------- */

test('CLI: summary 子命令输出结构化 JSON', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);
  const res = await runCliProcess(['summary', file, '--json']);

  assert.equal(res.code, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.pageCount, 4);
  assert.equal(json.metadata.author, 'Alice Chen');
  assert.equal(json.outline.length, 3);
  assert.equal(json.samplePages.length, 2);
  assert.equal(json.scannedLikely, false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: read 子命令支持 --pages 与 --max-chars', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);

  const res = await runCliProcess(['read', file, '--pages', '2-3', '--max-chars', '80']);
  assert.equal(res.code, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.deepEqual(json.requestedPages, [2, 3]);
  assert.equal(json.truncated, true);
  assert.ok(json.totalChars <= 80);
  assert.ok(json.nextPages);
  assert.match(json.pages[0].text, /Compressed Page Two Content/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: search 子命令支持 --regex / --ignore-case / --limit', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'main.pdf', MAIN_PDF);

  const plain = await runCliProcess(['search', file, '--query', 'marker', '--ignore-case', '--limit', '2']);
  assert.equal(plain.code, 0, plain.stderr);
  const plainJson = JSON.parse(plain.stdout);
  assert.equal(plainJson.matches.length, 2);
  assert.equal(plainJson.totalMatches, 5);
  assert.equal(plainJson.truncated, true);

  const re = await runCliProcess(['search', file, '--query', '(Alpha|ZEBRA)', '--regex']);
  assert.equal(re.code, 0, re.stderr);
  const reJson = JSON.parse(re.stdout);
  assert.equal(reJson.totalMatches, 2);
  assert.deepEqual(reJson.matches.map((m) => m.page), [2, 3]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: --help 返回 0 且含中文用法说明', async () => {
  const help = await runCliProcess(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /用法:/);
  assert.match(help.stdout, /--pages/);
  assert.match(help.stdout, /--max-chars/);
  assert.match(help.stdout, /--query/);
  assert.match(help.stdout, /summary/);
  assert.match(help.stdout, /read/);
  assert.match(help.stdout, /search/);
});

test('CLI: 错误返回非 0 退出码与结构化 JSON（stderr）', async () => {
  const dir = makeTempDir();
  const missing = await runCliProcess(['summary', path.join(dir, 'missing.pdf')]);
  assert.notEqual(missing.code, 0);
  const missingJson = JSON.parse(missing.stderr);
  assert.equal(missingJson.ok, false);
  assert.equal(missingJson.code, 'E_FILE_NOT_FOUND');
  assert.match(missingJson.error.message, /文件不存在/);

  const notPdf = writeTemp(dir, 'x.pdf', 'plain text');
  const bad = await runCliProcess(['summary', notPdf]);
  assert.notEqual(bad.code, 0);
  assert.equal(JSON.parse(bad.stderr).code, 'E_NOT_PDF');

  const locked = writeTemp(dir, 'locked.pdf', ENCRYPTED_PDF);
  const enc = await runCliProcess(['read', locked, '--pages', '1']);
  assert.notEqual(enc.code, 0);
  assert.equal(JSON.parse(enc.stderr).code, 'E_PDF_ENCRYPTED');

  const unknown = await runCliProcess(['bogus', notPdf]);
  assert.notEqual(unknown.code, 0);
  assert.equal(JSON.parse(unknown.stderr).code, 'E_UNKNOWN_COMMAND');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 引擎探测                                                                    */
/* -------------------------------------------------------------------------- */

test('loadPdfJs: 探测失败返回 null 而非抛错（供降级引擎接管）', async () => {
  const mod = await loadPdfJs();
  assert.ok(mod === null || typeof mod.getDocument === 'function');
});
