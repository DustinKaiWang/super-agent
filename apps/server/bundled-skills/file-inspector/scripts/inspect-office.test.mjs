/**
 * file-inspector / Wave 1A —— inspect-office 单测
 *
 * 全部测试数据在用例内动态生成：用纯 Node 的 zlib.deflateRawSync + 自实现 CRC32
 * 拼装最小合法 ZIP，从而构造真实可解析的 .docx / .xlsx / .pptx，以及恶意 `../evil`
 * 路径穿越样本。测试跨 Windows / Linux，临时文件一律落在 os.tmpdir()。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { crc32, readZipIndex, readZipEntryText, MAX_ENTRY_BYTES } from './_zip.mjs';
import {
  summarizeFile,
  readSlice,
  searchFile,
  runCli,
  parseRangeSpec,
  detectEncodingHint,
  InspectError,
} from './inspect-office.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'inspect-office.mjs');

/* -------------------------------------------------------------------------- */
/* 测试夹具：最小 ZIP 打包器                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 构造 ZIP Buffer。
 * @param {{name: string, data: Buffer|string, method?: number}[]} entries
 */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const entryCrc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x800, 6); // UTF-8 名称
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(entryCrc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(entryCrc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/* -------------------------------------------------------------------------- */
/* 测试夹具：最小 .docx / .xlsx / .pptx / 文本样本                              */
/* -------------------------------------------------------------------------- */

function makeDocxBuffer() {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>验收报告</w:t></w:r></w:p>
    <w:p><w:r><w:t>第一段正文：本项目为 file-inspector 解析能力验收。</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段正文：含关键字 MARKER_DOCX 便于搜索定位。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="2"/></w:pPr><w:r><w:t>子标题 &amp; 附录</w:t></w:r></w:p>
    <w:p><w:r><w:t>第三段正文：用于验证切片与截断行为。</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>结果</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>解析器</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>通过</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="2"><w:name w:val="标题 2"/></w:style>
</w:styles>`;

  return buildZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
  ]);
}

function makeXlsxBuffer() {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="销售明细" sheetId="1" r:id="rId1"/>
    <sheet name="汇总" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">
  <si><t>产品</t></si>
  <si><t>数量</t></si>
  <si><t>金额</t></si>
  <si><t>笔记本</t></si>
  <si><t>显示器</t></si>
  <si><t>合计 MARKER_XLSX</t></si>
  <si><t>指标</t></si>
</sst>`;

  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
    <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>12</v></c><c r="C2"><v>14400.5</v></c></row>
    <row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>3</v></c><c r="C3"><v>3600</v></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>内联文本</t></is></c><c r="B4"><v>1</v></c><c r="C4"><v>99</v></c></row>
  </sheetData>
</worksheet>`;

  const sheet2 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>6</v></c><c r="B1" t="s"><v>2</v></c></row>
    <row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2"><v>18099.5</v></c></row>
  </sheetData>
</worksheet>`;

  return buildZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: relsXml },
    { name: 'xl/sharedStrings.xml', data: sharedStringsXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1 },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2 },
  ]);
}

function makePptxBuffer() {
  const slide = (title, lines) => `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join('')}</p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  return buildZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
    { name: 'ppt/presentation.xml', data: '<?xml version="1.0"?><p:presentation/>' },
    { name: 'ppt/slides/slide1.xml', data: slide('方案总览', ['要点一：纯 Node 实现', '要点二：零外部依赖']) },
    { name: 'ppt/slides/slide2.xml', data: slide('关键指标 MARKER_PPTX', ['切片读取', '关键词定位']) },
    { name: 'ppt/slides/slide10.xml', data: slide('第十页：自然排序校验', ['slide10 应排在 slide2 之后']) },
  ]);
}

const CSV_CONTENT = ['编号,名称,备注', '1,甲项目,第一行', '2,乙项目,MARKER_CSV 命中', '3,丙项目,第三行', '4,丁项目,第四行', '5,戊项目,第五行', '6,己项目,第六行'].join('\n');

/* -------------------------------------------------------------------------- */
/* 临时目录管理                                                                */
/* -------------------------------------------------------------------------- */

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'file-inspector-test-'));
}

function writeTemp(dir, name, data) {
  const target = path.join(dir, name);
  fs.writeFileSync(target, data);
  return target;
}

/* -------------------------------------------------------------------------- */
/* _zip.mjs 单测                                                               */
/* -------------------------------------------------------------------------- */

test('_zip: 解析 Stored 与 Deflate 条目并读取文本', () => {
  const buf = buildZip([
    { name: 'a.txt', data: 'hello 世界', method: 0 },
    { name: 'b/c.txt', data: 'deflate 内容', method: 8 },
  ]);
  const index = readZipIndex(buf);
  assert.equal(index.list.length, 2);
  assert.equal(readZipEntryText(buf, index, 'a.txt'), 'hello 世界');
  assert.equal(readZipEntryText(buf, index, 'b/c.txt'), 'deflate 内容');
  assert.throws(() => readZipEntryText(buf, index, 'nope.txt'), /不存在条目/);
});

test('_zip: 拒绝绝对路径与 ../ 路径穿越条目', () => {
  assert.throws(
    () => readZipIndex(buildZip([{ name: '../evil.txt', data: 'x' }])),
    /路径穿越/,
  );
  assert.throws(
    () => readZipIndex(buildZip([{ name: 'word/../../evil.txt', data: 'x' }])),
    /路径穿越/,
  );
  assert.throws(
    () => readZipIndex(buildZip([{ name: '/etc/passwd', data: 'x' }])),
    /绝对路径/,
  );
  assert.throws(
    () => readZipIndex(buildZip([{ name: 'C:/windows/system32/x.dll', data: 'x' }])),
    /盘符/,
  );
});

test('_zip: 非法 ZIP 字节给出中文错误', () => {
  assert.throws(() => readZipIndex(Buffer.from('not a zip at all')), /不是合法的 ZIP|未找到中央目录/);
  assert.throws(() => readZipIndex(Buffer.alloc(8)), /不是合法的 ZIP/);
});

test('_zip: 超过解压上限时按 Zip Bomb 拒绝', () => {
  const big = Buffer.alloc(2 * 1024 * 1024, 0x41); // 2MB，高压缩比
  const buf = buildZip([{ name: 'bomb.txt', data: big, method: 8 }]);
  const index = readZipIndex(buf);
  assert.throws(
    () => readZipEntryText(buf, index, 'bomb.txt', { maxEntryBytes: 1024 * 1024 }),
    /超过安全上限|Zip Bomb/,
  );
  assert.equal(MAX_ENTRY_BYTES, 32 * 1024 * 1024);
  // 默认上限下仍可正常读取
  assert.equal(readZipEntryText(buf, index, 'bomb.txt').length, big.length);
});

/* -------------------------------------------------------------------------- */
/* summary                                                                     */
/* -------------------------------------------------------------------------- */

test('summary: docx 输出段落/表格/标题大纲与预览', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'report.docx', makeDocxBuffer());
  const s = await summarizeFile(file);
  assert.equal(s.format, 'docx');
  assert.equal(s.paragraphCount, 5);
  assert.equal(s.tableCount, 1);
  assert.deepEqual(s.headings.map((h) => h.index), [1, 4]);
  assert.equal(s.headings[0].level, 1);
  assert.equal(s.headings[0].text, '验收报告');
  assert.equal(s.headings[1].level, 2);
  assert.equal(s.headings[1].text, '子标题 & 附录');
  assert.equal(s.preview.length, 3);
  assert.ok(JSON.stringify(s).length < 4096, 'summary 输出应保持紧凑（<4KB）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('summary: xlsx 输出工作表列表、行列数与表头预览', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'data.xlsx', makeXlsxBuffer());
  const s = await summarizeFile(file);
  assert.equal(s.format, 'xlsx');
  assert.equal(s.sheetCount, 2);
  const [first, second] = s.sheets;
  assert.equal(first.index, 1);
  assert.equal(first.name, '销售明细');
  assert.equal(first.rowCount, 4);
  assert.equal(first.colCount, 3);
  assert.deepEqual(first.header, ['产品', '数量', '金额']);
  assert.equal(second.index, 2);
  assert.equal(second.name, '汇总');
  assert.equal(second.rowCount, 2);
  assert.deepEqual(second.header, ['指标', '金额']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('summary: pptx 按自然数值顺序列出幻灯片标题', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'deck.pptx', makePptxBuffer());
  const s = await summarizeFile(file);
  assert.equal(s.format, 'pptx');
  assert.equal(s.slideCount, 3);
  assert.deepEqual(s.slides.map((x) => x.slideIndex), [1, 2, 3]);
  assert.equal(s.slides[0].title, '方案总览');
  assert.equal(s.slides[1].title, '关键指标 MARKER_PPTX');
  assert.equal(s.slides[2].title, '第十页：自然排序校验');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('summary: csv 输出编码提示、行数与首行预览', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'data.csv', CSV_CONTENT);
  const s = await summarizeFile(file);
  assert.equal(s.format, 'csv');
  assert.equal(s.lineCount, 7);
  assert.equal(s.preview.length, 5);
  assert.equal(s.preview[0], '编号,名称,备注');
  assert.equal(s.firstRowColumns, 3);
  assert.equal(s.encoding, 'utf-8');
  assert.match(s.encodingHint, /UTF-8/);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* read 切片                                                                   */
/* -------------------------------------------------------------------------- */

test('read: docx 段落切片与表格切片', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'report.docx', makeDocxBuffer());
  const r1 = await readSlice(file, { paragraphs: '2-3' });
  assert.equal(r1.totalCount, 5);
  assert.deepEqual(r1.range, { start: 2, end: 3, requested: '2-3', unit: 'paragraph' });
  assert.match(r1.content, /第一段正文/);
  assert.match(r1.content, /MARKER_DOCX/);
  assert.equal(r1.truncated, false);

  const r2 = await readSlice(file, { tables: '1-1' });
  assert.equal(r2.totalCount, 1);
  assert.match(r2.content, /\| 项目 \| 结果 \|/);
  assert.match(r2.content, /\| 解析器 \| 通过 \|/);

  const r3 = await readSlice(file, { paragraphs: '99-120' });
  assert.equal(r3.content, '');
  assert.match(r3.note, /超出范围/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: docx 受 --max-chars 截断并返回真实结束位置', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'report.docx', makeDocxBuffer());
  const r = await readSlice(file, { paragraphs: '1-5', maxChars: 40 });
  assert.equal(r.truncated, true);
  assert.ok(r.content.length <= 40);
  assert.ok(r.range.end < 5);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: xlsx 按名称/序号选表，md 与 json 两种格式', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'data.xlsx', makeXlsxBuffer());

  const md = await readSlice(file, { sheet: '销售明细', rows: '1-4' });
  assert.equal(md.sheet.name, '销售明细');
  assert.equal(md.totalCount, 4);
  assert.match(md.content, /\| 产品 \| 数量 \| 金额 \|/);
  assert.match(md.content, /笔记本/);
  assert.match(md.content, /14400\.5/);
  assert.match(md.content, /内联文本/);

  const byIndex = await readSlice(file, { sheet: '2', rows: '1-2', format: 'json' });
  assert.equal(byIndex.sheet.name, '汇总');
  const parsed = JSON.parse(byIndex.content);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1]._row, 2);
  assert.equal(parsed[1]['指标'], '合计 MARKER_XLSX');
  assert.equal(parsed[1]['金额'], '18099.5');

  const json = await readSlice(file, { sheet: '1', rows: '1-4', format: 'json' });
  const rows = JSON.parse(json.content);
  assert.equal(rows.length, 4);
  assert.equal(rows[1]['产品'], '笔记本');
  assert.equal(rows[1]['数量'], '12');
  assert.equal(rows[1]['金额'], '14400.5');

  await assert.rejects(() => readSlice(file, { sheet: '不存在的表' }), /未找到工作表/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: xlsx json 输出在 --max-chars 下仍保持合法 JSON', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'data.xlsx', makeXlsxBuffer());
  const r = await readSlice(file, { sheet: '1', rows: '1-4', format: 'json', maxChars: 80 });
  assert.equal(r.truncated, true);
  const rows = JSON.parse(r.content); // 不合法 JSON 会直接抛错
  assert.ok(rows.length >= 1 && rows.length < 4);
  assert.ok(r.range.end < 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: pptx 幻灯片切片输出标题与正文要点', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'deck.pptx', makePptxBuffer());
  const r = await readSlice(file, { slides: '2-3' });
  assert.equal(r.totalCount, 3);
  assert.match(r.content, /## 第 2 页: 关键指标 MARKER_PPTX/);
  assert.match(r.content, /- 切片读取/);
  assert.match(r.content, /## 第 3 页: 第十页：自然排序校验/);
  assert.equal(r.truncated, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: 文本文件流式跳行读取并统计总行数', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'data.csv', CSV_CONTENT);
  const r = await readSlice(file, { lines: '2-4' });
  assert.equal(r.totalCount, 7);
  assert.deepEqual(r.range, { start: 2, end: 4, requested: '2-4', unit: 'line' });
  assert.match(r.content, /^\[2\] 1,甲项目/);
  assert.match(r.content, /\[4\] 3,丙项目/);
  assert.doesNotMatch(r.content, /\[5\]/);

  const cut = await readSlice(file, { lines: '1-7', maxChars: 30 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.content.length <= 30);
  assert.equal(cut.totalCount, 7);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read: 区间表达式解析（含非法输入）', () => {
  assert.deepEqual(parseRangeSpec('1-40', 100), { start: 1, end: 40, empty: false, outOfRange: false });
  assert.deepEqual(parseRangeSpec('7', 100), { start: 7, end: 7, empty: false, outOfRange: false });
  assert.deepEqual(parseRangeSpec('5-', 100), { start: 5, end: 100, empty: false, outOfRange: false });
  assert.deepEqual(parseRangeSpec('-20', 100), { start: 1, end: 20, empty: false, outOfRange: false });
  assert.equal(parseRangeSpec('90-200', 100).end, 100);
  assert.equal(parseRangeSpec('200-300', 100).outOfRange, true);
  assert.throws(() => parseRangeSpec('abc', 100), InspectError);
  assert.throws(() => parseRangeSpec('9-3', 100), /结束序号小于起始序号/);
  assert.throws(() => parseRangeSpec('', 100), /区间表达式为空/);
});

/* -------------------------------------------------------------------------- */
/* search                                                                      */
/* -------------------------------------------------------------------------- */

test('search: docx 命中段落与表格单元格锚点', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'report.docx', makeDocxBuffer());

  const p = await searchFile(file, { query: 'MARKER_DOCX' });
  assert.equal(p.totalMatches, 1);
  assert.equal(p.matches[0].anchor, 'paragraph[3]');
  assert.match(p.matches[0].snippet, /MARKER_DOCX/);

  const t = await searchFile(file, { query: '通过' });
  assert.equal(t.matches[0].anchor, 'table[1].r2.c2');

  const ci = await searchFile(file, { query: 'marker_docx', ignoreCase: true });
  assert.equal(ci.totalMatches, 1);

  const none = await searchFile(file, { query: '不存在的词' });
  assert.equal(none.totalMatches, 0);
  assert.deepEqual(none.matches, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: xlsx / pptx / 文本的锚点定位', async () => {
  const dir = makeTempDir();

  const xlsx = writeTemp(dir, 'data.xlsx', makeXlsxBuffer());
  const xs = await searchFile(xlsx, { query: 'MARKER_XLSX' });
  assert.equal(xs.totalMatches, 1);
  assert.equal(xs.matches[0].anchor, 'sheet[汇总].row[2].col[1]');

  const pptx = writeTemp(dir, 'deck.pptx', makePptxBuffer());
  const ps = await searchFile(pptx, { query: 'MARKER_PPTX' });
  assert.equal(ps.matches[0].anchor, 'slide[2]');

  const csv = writeTemp(dir, 'data.csv', CSV_CONTENT);
  const cs = await searchFile(csv, { query: 'MARKER_CSV' });
  assert.equal(cs.totalMatches, 1);
  assert.equal(cs.matches[0].line, 3);
  assert.equal(cs.matches[0].anchor, 'line[3]');

  const limited = await searchFile(csv, { query: '项目', limit: 2 });
  assert.equal(limited.matches.length, 2);
  assert.ok(limited.totalMatches > 2);

  await assert.rejects(() => searchFile(csv, {}), /--query/);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* CLI 端到端                                                                  */
/* -------------------------------------------------------------------------- */

function runCliProcess(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

test('CLI: summary / read / search 输出合法 JSON', async () => {
  const dir = makeTempDir();
  const docx = writeTemp(dir, 'report.docx', makeDocxBuffer());

  const sum = await runCliProcess(['summary', docx]);
  assert.equal(sum.code, 0, sum.stderr);
  const sumJson = JSON.parse(sum.stdout);
  assert.equal(sumJson.format, 'docx');
  assert.equal(sumJson.tableCount, 1);

  const rd = await runCliProcess(['read', docx, '--paragraphs', '1-2', '--max-chars', '200']);
  assert.equal(rd.code, 0, rd.stderr);
  const rdJson = JSON.parse(rd.stdout);
  assert.equal(rdJson.totalCount, 5);
  assert.equal(rdJson.range.start, 1);
  assert.ok(rdJson.content.length <= 200);

  const se = await runCliProcess(['search', docx, '--query', 'MARKER_DOCX', '--limit', '5']);
  assert.equal(se.code, 0, se.stderr);
  const seJson = JSON.parse(se.stdout);
  assert.equal(seJson.matches[0].anchor, 'paragraph[3]');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: --help 返回 0 且含中文用法；错误返回非 0 与结构化 JSON', async () => {
  const help = await runCliProcess(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /用法:/);
  assert.match(help.stdout, /--paragraphs/);

  const dir = makeTempDir();
  const bad = await runCliProcess(['summary', path.join(dir, 'missing.docx')]);
  assert.notEqual(bad.code, 0);
  const errJson = JSON.parse(bad.stderr);
  assert.equal(errJson.error.code, 'E_FILE_NOT_FOUND');
  assert.match(errJson.error.message, /文件不存在/);

  const badExt = writeTemp(dir, 'x.bin', 'binary');
  const err2 = await runCliProcess(['summary', badExt]);
  assert.notEqual(err2.code, 0);
  assert.equal(JSON.parse(err2.stderr).error.code, 'E_UNSUPPORTED_FORMAT');

  const evil = writeTemp(dir, 'evil.docx', buildZip([{ name: '../evil.txt', data: 'pwn' }]));
  const err3 = await runCliProcess(['summary', evil]);
  assert.notEqual(err3.code, 0);
  assert.match(JSON.parse(err3.stderr).error.message, /路径穿越/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('runCli: 以注入 IO 调用时不写真实进程流', async () => {
  const dir = makeTempDir();
  const csv = writeTemp(dir, 'data.csv', CSV_CONTENT);
  const out = [];
  const errs = [];
  const code = await runCli(['read', csv, '--lines', '1-2'], {
    stdout: (s) => out.push(s),
    stderr: (s) => errs.push(s),
  });
  assert.equal(code, 0);
  assert.equal(errs.length, 0);
  const payload = JSON.parse(out.join(''));
  assert.equal(payload.totalCount, 7);

  const badCode = await runCli(['bogus', csv], {
    stdout: (s) => out.push(s),
    stderr: (s) => errs.push(s),
  });
  assert.equal(badCode, 1);
  assert.equal(JSON.parse(errs.join('')).error.code, 'E_UNKNOWN_COMMAND');
  fs.rmSync(dir, { recursive: true, force: true });
});


/* -------------------------------------------------------------------------- */
/* 编码探测与 GB18030 自动降级                                                 */
/* -------------------------------------------------------------------------- */

/**
 * GBK 编码的三行 CSV：`编号,名称,备注` / `1,甲项目,第一行` / `2,乙项目,GBK_MARKER 命中`。
 * 用写死的字节而不是运行时转码，避免测试依赖宿主环境的编码器。
 */
const GBK_CSV_BYTES = Buffer.from([
  0xb1, 0xe0, 0xba, 0xc5, 0x2c, 0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xb1, 0xb8, 0xd7,
  0xa2, 0x0a, 0x31, 0x2c, 0xbc, 0xd7, 0xcf, 0xee, 0xc4, 0xbf, 0x2c, 0xb5, 0xda,
  0xd2, 0xbb, 0xd0, 0xd0, 0x0a, 0x32, 0x2c, 0xd2, 0xd2, 0xcf, 0xee, 0xc4, 0xbf,
  0x2c, 0x47, 0x42, 0x4b, 0x5f, 0x4d, 0x41, 0x52, 0x4b, 0x45, 0x52, 0x20, 0xc3,
  0xfc, 0xd6, 0xd0, 0x0a, 0x33, 0x2c, 0xb1, 0xfb, 0xcf, 0xee, 0xc4, 0xbf, 0x2c,
  0xb5, 0xda, 0xc8, 0xfd, 0xd0, 0xd0, 0x0a,
]);

test('encoding: GBK 文本被识别为 gb18030 并在 summary/read/search 中透出 encoding', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'legacy.csv', GBK_CSV_BYTES);

  const hint = detectEncodingHint(file);
  assert.equal(hint.encoding, 'gb18030');
  assert.equal(hint.decoderLabel, 'gb18030');
  assert.match(hint.hint, /GB18030/);

  const s = await summarizeFile(file);
  assert.equal(s.format, 'csv');
  assert.equal(s.lineCount, 4);
  assert.equal(s.encoding, 'gb18030');
  assert.match(s.encodingHint, /GB18030/);
  assert.equal(s.preview[0], '编号,名称,备注');
  assert.equal(s.preview[1], '1,甲项目,第一行');
  assert.equal(s.firstRowColumns, 3);

  const r = await readSlice(file, { lines: '2-3' });
  assert.equal(r.totalCount, 4);
  assert.equal(r.encoding, 'gb18030');
  assert.match(r.content, /\[2\] 1,甲项目,第一行/);
  assert.match(r.content, /\[3\] 2,乙项目,GBK_MARKER 命中/);

  const found = await searchFile(file, { query: '乙项目' });
  assert.equal(found.totalMatches, 1);
  assert.equal(found.matches[0].line, 3);
  assert.equal(found.matches[0].anchor, 'line[3]');
  assert.match(found.matches[0].snippet, /GBK_MARKER/);
  assert.equal(found.encoding, 'gb18030');
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * GBK 编码的 AutoCAD 错误日志：`AutoCAD error log` / `致命错误` / `line 2`。
 * 同样写死字节，覆盖 .err 等工程日志后缀进入文本白名单后的 GB18030 解码链路。
 */
const GBK_ERR_BYTES = Buffer.from([
  0x41, 0x75, 0x74, 0x6f, 0x43, 0x41, 0x44, 0x20, 0x65, 0x72, 0x72, 0x6f, 0x72,
  0x20, 0x6c, 0x6f, 0x67, 0x0a,
  0xd6, 0xc2, 0xc3, 0xfc, 0xb4, 0xed, 0xce, 0xf3, 0x0a,
  0x6c, 0x69, 0x6e, 0x65, 0x20, 0x32, 0x0a,
]);

test('encoding: .err 工程日志纳入文本白名单且 GBK 中文正常解码', async () => {
  const dir = makeTempDir();
  const file = writeTemp(dir, 'acad.err', GBK_ERR_BYTES);

  const s = await summarizeFile(file);
  assert.equal(s.format, 'err');
  assert.equal(s.encoding, 'gb18030');
  assert.match(s.encodingHint, /GB18030/);
  assert.equal(s.lineCount, 3);
  assert.match(s.preview[1], /致命错误/);

  const r = await readSlice(file, { lines: '2-2' });
  assert.equal(r.encoding, 'gb18030');
  assert.match(r.content, /致命错误/);

  const found = await searchFile(file, { query: '致命错误' });
  assert.equal(found.encoding, 'gb18030');
  assert.equal(found.totalMatches, 1);
  assert.equal(found.matches[0].line, 2);
  assert.match(found.matches[0].snippet, /致命错误/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('encoding: BOM 与二进制内容走各自的编码分支', () => {
  const dir = makeTempDir();

  const bom = writeTemp(dir, 'bom.csv', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('编号,名称\n1,甲项目\n', 'utf8')]));
  const bomHint = detectEncodingHint(bom);
  assert.equal(bomHint.encoding, 'utf-8-bom');
  assert.equal(bomHint.decoderLabel, 'utf-8');

  const utf16 = writeTemp(dir, 'u16.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a,b\n', 'utf16le')]));
  assert.equal(detectEncodingHint(utf16).encoding, 'utf-16le');

  const binary = writeTemp(dir, 'blob.txt', Buffer.from([0x41, 0x00, 0x42, 0x00]));
  const binHint = detectEncodingHint(binary);
  assert.equal(binHint.encoding, 'binary');
  assert.equal(binHint.decoderLabel, 'utf-8');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('encoding: UTF-8 长文本中文不被误判为 GB18030', async () => {
  const dir = makeTempDir();
  const rows = ['编号,名称,备注'];
  for (let i = 1; i <= 120; i += 1) rows.push(`${i},项目${i},长中文备注内容第${i}行——含标点《》`);
  const file = writeTemp(dir, 'long.csv', rows.join('\n'));

  const s = await summarizeFile(file);
  assert.equal(s.encoding, 'utf-8');
  assert.equal(s.lineCount, 121);
  assert.equal(s.preview[0], '编号,名称,备注');
  fs.rmSync(dir, { recursive: true, force: true });
});
