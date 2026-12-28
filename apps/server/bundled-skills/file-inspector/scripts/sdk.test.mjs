/**
 * file-inspector —— sdk 统一薄封装单测
 *
 * 全部测试数据在用例内动态生成，临时文件落在 os.tmpdir()，跨 Windows / Linux 稳定运行。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  detectFileCategory,
  summarize,
  read,
  search,
  inspectCad,
  loadCadDatabase,
  cadViewports,
  cadArea,
  cadBatchText,
  mapPaperPointToModel,
  computePolylineLoopArea,
  computeNetArea,
  extractPlainText,
  probePythonRuntime,
  parseDxfBuffer,
  cleanCadText,
  parseAcadVersionMagic,
  inspectDwgHeader,
  parseDocxBuffer,
  parseXlsxBuffer,
  parsePptxBuffer,
  readZipIndex,
  renderCad,
  profilePdf,
  renderPdf,
} from './sdk.mjs';

const SDK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sdk.mjs');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-inspector-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildSyntheticDxf() {
  const lines = [];
  const push = (code, value) => {
    lines.push(String(code), String(value));
  };
  const entity = (type, fields) => {
    push(0, type);
    for (const [code, value] of fields) push(code, value);
  };

  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1027');
  push(9, '$INSUNITS');
  push(70, '4');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'TABLES');
  push(0, 'TABLE');
  push(2, 'LAYER');
  for (const [name, color] of [['0', 7], ['WALL', 1], ['TEXT', 3]]) {
    push(0, 'LAYER');
    push(2, name);
    push(70, '0');
    push(62, String(color));
    push(6, 'CONTINUOUS');
  }
  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'ENTITIES');
  entity('TEXT', [[8, 'TEXT'], [10, '10'], [20, '20'], [40, '3'], [1, 'PLAN-01 首层平面']]);
  entity('LINE', [[8, 'WALL'], [10, '0'], [20, '0'], [11, '1000'], [21, '0']]);
  entity('LINE', [[8, 'WALL'], [10, '1000'], [20, '0'], [11, '1000'], [21, '600']]);
  entity('CIRCLE', [[8, 'WALL'], [10, '500'], [20, '300'], [40, '100']]);
  push(0, 'ENDSEC');
  push(0, 'EOF');

  return `${lines.join('\r\n')}\r\n`;
}

test('detectFileCategory classifies extensions case-insensitively', () => {
  const cases = [
    ['plan.dwg', 'cad'],
    ['plan.DXF', 'cad'],
    ['manual.pdf', 'pdf'],
    ['report.DOCX', 'office'],
    ['data.xlsx', 'office'],
    ['deck.pptx', 'office'],
    ['data.csv', 'text'],
    ['data.tsv', 'text'],
    ['notes.txt', 'text'],
    ['README.md', 'text'],
    ['config.json', 'text'],
    ['server.log', 'text'],
    ['archive.bin', 'unknown'],
    ['noextension', 'unknown'],
    ['', 'unknown'],
  ];
  for (const [file, expected] of cases) {
    assert.equal(detectFileCategory(file), expected, file);
  }
});

test('summarize / read / search route text and CSV through inspect-office', async (t) => {
  const dir = makeTempDir(t);
  const csvPath = path.join(dir, 'data.csv');
  fs.writeFileSync(csvPath, 'id,name,note\n1,Alpha,first row\n2,Beta,needle here\n3,Gamma,last row\n', 'utf8');

  const summary = await summarize(csvPath);
  assert.equal(summary.format, 'csv');
  assert.equal(summary.lineCount, 4);
  assert.equal(summary.delimiter, ',');
  assert.equal(summary.firstRowColumns, 3);

  const slice = await read(csvPath, { lines: '2-3' });
  assert.equal(slice.range.unit, 'line');
  assert.match(slice.content, /Alpha/);
  assert.match(slice.content, /Beta/);
  assert.doesNotMatch(slice.content, /Gamma/);

  const found = await search(csvPath, 'needle', { ignoreCase: true });
  assert.equal(found.format, 'csv');
  assert.equal(found.totalMatches, 1);
  assert.equal(found.matches[0].line, 3);
  assert.match(found.matches[0].snippet, /needle here/);

  const txtPath = path.join(dir, 'notes.txt');
  fs.writeFileSync(txtPath, 'line one\nline two MARKER\nline three\n', 'utf8');
  const txtSlice = await read(txtPath, { lines: '2-2' });
  assert.match(txtSlice.content, /MARKER/);
  const txtFound = await search(txtPath, 'marker', { ignoreCase: true });
  assert.equal(txtFound.matches[0].anchor, 'line[2]');

  await assert.rejects(() => search(csvPath, ''), { code: 'E_MISSING_QUERY' });
  await assert.rejects(() => summarize(path.join(dir, 'sample.bin')), { code: 'E_UNSUPPORTED_FORMAT' });
});

test('summarize / read / search / inspectCad route CAD files through inspect-dwg', async (t) => {
  const dir = makeTempDir(t);
  const dxfPath = path.join(dir, 'plan.dxf');
  fs.writeFileSync(dxfPath, buildSyntheticDxf(), 'utf8');

  const summary = await summarize(dxfPath);
  assert.equal(summary.format, 'dxf');
  assert.equal(summary.engine, 'dxf-native');
  assert.equal(summary.acadVersionName, 'AutoCAD 2013');
  assert.equal(summary.layerCount, 3);
  assert.ok(summary.counts && typeof summary.counts === 'object');

  const textRead = await read(dxfPath, { query: 'PLAN-01' });
  assert.equal(textRead.total, 1);
  assert.match(textRead.items[0].text, /PLAN-01/);

  const queryRead = await read(dxfPath, { layer: 'WALL', type: 'LINE' });
  assert.equal(queryRead.total, 2);
  assert.ok(queryRead.items.every((item) => item.type === 'LINE' && item.layer === 'WALL'));

  const found = await search(dxfPath, 'plan-01');
  assert.equal(found.total, 1);
  assert.equal(found.items[0].kind, 'text');
  assert.match(found.items[0].text, /PLAN-01/);

  const direct = await inspectCad(dxfPath, 'summary');
  assert.equal(direct.format, 'dxf');
  assert.equal(direct.engine, 'dxf-native');

  const badCommand = await inspectCad(dxfPath, 'not-a-command');
  assert.equal(badCommand.error, 'USAGE');

  const queried = await inspectCad(dxfPath, 'query', { layer: 'WALL', type: 'CIRCLE' });
  assert.equal(queried.total, 1);
  assert.equal(queried.items[0].radius, 100);

  const rendered = await inspectCad(dxfPath, 'render', { dryRun: true });
  assert.equal(rendered.dryRun, true);
  assert.ok(rendered.bytes > 0);
  assert.equal(rendered.elementCount, 4);
  assert.equal(typeof rendered.viewBox, 'string');

  const outPath = path.join(dir, 'plan.svg');
  const written = await inspectCad(dxfPath, 'render', { out: outPath });
  assert.equal(written.outPath, outPath);
  assert.ok(fs.existsSync(outPath));
});

test('sdk calls keep stdout clean (loaded by a one-off Node script)', (t) => {
  const dir = makeTempDir(t);
  const dxfPath = path.join(dir, 'plan.dxf');
  fs.writeFileSync(dxfPath, buildSyntheticDxf(), 'utf8');

  const script = [
    'const sdk = await import(process.env.SDK_URL);',
    'const summary = await sdk.summarize(process.env.DXF_PATH);',
    'if (summary.format !== "dxf") process.exit(2);',
    'const text = await sdk.read(process.env.DXF_PATH, { query: "PLAN-01" });',
    'if (text.total !== 1) process.exit(3);',
    'const found = await sdk.search(process.env.DXF_PATH, "plan-01");',
    'if (found.total !== 1) process.exit(4);',
    'const direct = await sdk.inspectCad(process.env.DXF_PATH, "summary");',
    'if (direct.format !== "dxf") process.exit(5);',
  ].join('\n');

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SDK_URL: pathToFileURL(SDK_PATH).href,
      DXF_PATH: dxfPath,
    },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
});

test('sdk re-exports low-level parsers for custom scripts', () => {
  for (const fn of [
    parseDxfBuffer,
    cleanCadText,
    parseAcadVersionMagic,
    inspectDwgHeader,
    parseDocxBuffer,
    parseXlsxBuffer,
    parsePptxBuffer,
    readZipIndex,
  ]) {
    assert.equal(typeof fn, 'function');
  }

  const magic = parseAcadVersionMagic(Buffer.from('AC1027rest-of-header', 'latin1'));
  assert.equal(magic.acadVersionName, 'AutoCAD 2013');
  assert.equal(inspectDwgHeader(Buffer.from('not-a-dwg', 'latin1')).ok, false);
  assert.equal(cleanCadText('{\\fSimSun|b0|i0;首层}\\P%%c100'), '首层\n∅100');

  const model = parseDxfBuffer(Buffer.from(buildSyntheticDxf(), 'utf8'));
  assert.equal(model.format, 'dxf');
  assert.equal(model.texts.length, 1);
});

/**
 * 合成「图纸空间 + 洞口 + 引线」DXF：覆盖 loadCadDatabase 的
 * modelEntities / paperEntities / viewports / hatches / leaders / attribs / spaces。
 */
function buildSheetDxf() {
  const lines = [];
  const push = (code, value) => lines.push(String(code), String(value));
  const entity = (type, fields) => {
    push(0, type);
    for (const [code, value] of fields) push(code, value);
  };

  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1027');
  push(9, '$INSUNITS');
  push(70, '4');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'TABLES');
  push(0, 'TABLE');
  push(2, 'LAYER');
  for (const [name, color] of [['0', 7], ['AREA', 3], ['WALL', 1], ['TEXT', 2]]) {
    push(0, 'LAYER');
    push(2, name);
    push(70, '0');
    push(62, String(color));
    push(6, 'CONTINUOUS');
  }
  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'BLOCKS');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'ENTITIES');
  // 2000x2000 闭合多段线外框
  entity('LWPOLYLINE', [
    [8, 'AREA'], [90, '4'], [70, '1'],
    [10, '0'], [20, '0'],
    [10, '2000'], [20, '0'], [42, '0'],
    [10, '2000'], [20, '2000'],
    [10, '0'], [20, '2000'],
  ]);
  // HATCH：1000x1000 洞口环
  entity('HATCH', [
    [8, 'AREA'], [70, '0'], [71, '0'], [91, '1'], [92, '1'], [93, '4'],
    [72, '1'], [10, '500'], [20, '500'], [11, '1500'], [21, '500'],
    [72, '1'], [10, '1500'], [20, '500'], [11, '1500'], [21, '1500'],
    [72, '1'], [10, '1500'], [20, '1500'], [11, '500'], [21, '1500'],
    [72, '1'], [10, '500'], [20, '1500'], [11, '500'], [21, '500'],
    [97, '0'],
  ]);
  entity('LEADER', [
    [8, 'TEXT'], [71, '1'], [72, '0'], [76, '1'],
    [10, '300'], [20, '300'],
    [10, '600'], [20, '400'],
  ]);
  entity('TEXT', [[8, 'TEXT'], [10, '620'], [20, '410'], [40, '50'], [1, 'MT-04 弧 5.900']]);
  entity('TEXT', [[8, 'TEXT'], [10, '700'], [20, '500'], [40, '50'], [1, 'DN100 给水管']]);
  entity('ATTRIB', [[8, 'TITLE'], [10, '510'], [20, '10'], [40, '2.5'], [1, 'A-01'], [2, '图号']]);
  entity('CIRCLE', [[8, 'WALL'], [10, '500'], [20, '300'], [40, '100']]);
  // 图纸空间（组码 67=1）：说明文字 + 两个视口
  entity('TEXT', [[8, 'TEXT'], [67, '1'], [10, '10'], [20, '10'], [40, '2'], [1, '图纸说明']]);
  entity('VIEWPORT', [
    [8, '0'], [10, '100'], [20, '50'], [40, '200'], [41, '150'],
    [12, '5000'], [22, '2500'], [45, '1500'], [51, '0'], [69, '2'],
  ]);
  entity('VIEWPORT', [[8, '0'], [10, '0'], [20, '0'], [40, '300'], [41, '200'], [69, '1']]);
  push(0, 'ENDSEC');
  push(0, 'EOF');
  return `${lines.join('\r\n')}\r\n`;
}

test('loadCadDatabase returns the full split model in a single decode', async (t) => {
  const dir = makeTempDir(t);
  const dxfPath = path.join(dir, 'sheets.dxf');
  fs.writeFileSync(dxfPath, buildSheetDxf(), 'utf8');

  const db = await loadCadDatabase(dxfPath);
  assert.equal(db.error, undefined);
  assert.equal(db.format, 'dxf');
  assert.equal(db.filePath, dxfPath);
  assert.equal(db.acadVersionName, 'AutoCAD 2013');
  assert.ok(Array.isArray(db.layers) && db.layers.length >= 4);
  assert.ok(Array.isArray(db.blocks));

  // 模型/图纸空间实体分区互补且不重叠
  assert.ok(db.modelEntities.length > 0);
  assert.ok(db.paperEntities.length > 0);
  assert.ok(db.paperEntities.every((item) => item.space === 'paper' || item.space === undefined || item.space === 'paper'));
  const modelTexts = db.modelEntities.filter((item) => item.type === 'TEXT').map((item) => item.text);
  assert.ok(modelTexts.some((text) => /MT-04/.test(text)));
  assert.ok(db.paperEntities.some((item) => /图纸说明/.test(String(item.text ?? ''))));

  // 侧表齐全：视口 / HATCH / LEADER / ATTRIB
  assert.equal(db.viewports.length, 2);
  assert.equal(db.viewports.filter((viewport) => viewport.isOverallPaperViewport).length, 1);
  assert.equal(db.hatches.length, 1);
  assert.equal(db.leaders.length, 1);
  assert.ok(db.attribs.length >= 1);

  // spaces 统计与实体分区口径一致
  assert.equal(db.spaces.model.entityCount, db.modelEntities.length);
  assert.equal(db.spaces.paper.entityCount, db.paperEntities.length);
  assert.equal(db.spaces.paper.viewportCount, 1);

  // raw 保留完整统一模型，供深度定制脚本继续使用
  assert.equal(db.raw.format, 'dxf');
  assert.ok(Array.isArray(db.raw.texts));
});

test('loadCadDatabase reports missing files as structured errors without throwing', async (t) => {
  const dir = makeTempDir(t);
  const missing = path.join(dir, 'nope.dxf');

  const result = await loadCadDatabase(missing);
  assert.equal(result.error, 'FILE_NOT_FOUND');
  assert.match(result.message, /Cannot read file/);
  assert.equal(result.path, missing);

  const unsupported = path.join(dir, 'plan.txt');
  fs.writeFileSync(unsupported, 'not a drawing', 'utf8');
  const badFormat = await loadCadDatabase(unsupported);
  assert.equal(badFormat.error, 'UNSUPPORTED_FORMAT');
});

test('cadViewports / cadArea / cadBatchText wrap the CLI results', async (t) => {
  const dir = makeTempDir(t);
  const dxfPath = path.join(dir, 'sheets.dxf');
  fs.writeFileSync(dxfPath, buildSheetDxf(), 'utf8');

  const viewports = await cadViewports(dxfPath);
  assert.equal(viewports.total, 2);
  assert.equal(viewports.mappedViewportCount, 1);

  // [200,100] 落在首个视口 paperBbox 中心，按 scale=0.1 投影回模型空间
  const mapped = await cadViewports(dxfPath, { mapPoint: [200, 100] });
  assert.equal(mapped.mapPoint.matched, true);
  assert.deepEqual(mapped.mapPoint.modelPoint, { x: 6000, y: 3000 });
  assert.equal(mapped.mapPoint.viewport.id, 2);

  // 2000x2000 外框减去 1000x1000 洞口 = 3 m²
  const area = await cadArea(dxfPath, { unit: 'mm' });
  assert.equal(area.unit, 'mm');
  assert.equal(area.loopCount, 2);
  assert.equal(area.netAreaRaw, 3000000);
  assert.equal(area.netAreaSqm, 3);

  // 数组与逗号串两种写法等价；单次加载即可按关键词分组
  const batch = await cadBatchText(dxfPath, ['MT-04', '图纸说明']);
  assert.equal(batch.total, 2);
  assert.deepEqual(batch.queries, ['MT-04', '图纸说明']);
  const byQuery = Object.fromEntries(batch.grouped.map((group) => [group.query, group]));
  assert.equal(byQuery['MT-04'].total, 1);
  assert.equal(byQuery['图纸说明'].items[0].space, 'paper');
  assert.deepEqual(byQuery['MT-04'].items[0].matchedQueries, ['MT-04']);
  assert.deepEqual(byQuery['MT-04'].items[0].leaderTip, { x: 300, y: 300, distance: 338.378, layer: 'TEXT' });

  const csvStyle = await cadBatchText(dxfPath, 'MT-04,图纸说明', { limit: 5 });
  assert.equal(csvStyle.total, 2);
  assert.equal(csvStyle.limit, 5);
});

test('sdk re-exports CAD geometry helpers for one-off scripts', () => {
  const loopArea = computePolylineLoopArea([
    { x: 0, y: 0 }, { x: 2000, y: 0 }, { x: 2000, y: 2000 }, { x: 0, y: 2000 },
  ]);
  assert.equal(loopArea.area, 4000000);

  const net = computeNetArea(
    [
      { vertices: [{ x: 0, y: 0 }, { x: 2000, y: 0 }, { x: 2000, y: 2000 }, { x: 0, y: 2000 }], layer: 'AREA' },
      { vertices: [{ x: 500, y: 500 }, { x: 1500, y: 500 }, { x: 1500, y: 1500 }, { x: 500, y: 1500 }], layer: 'AREA' },
    ],
    { unit: 'mm' },
  );
  assert.equal(net.netAreaSqm, 3);

  const mapped = mapPaperPointToModel(
    { x: 200, y: 100 },
    [{
      id: 2,
      scale: 0.1,
      paperBbox: { minX: 0, minY: -25, maxX: 200, maxY: 125 },
      paperCenter: { x: 100, y: 50 },
      viewCenter: { x: 5000, y: 2500 },
    }],
  );
  assert.equal(mapped.matched, true);
  assert.deepEqual(mapped.modelPoint, { x: 6000, y: 3000 });

  // libredwg 的 ATTRIB.text 常是嵌套对象：extractPlainText 负责剥壳成纯文本
  assert.equal(extractPlainText({ text: { text: '  MT-04  ' } }), 'MT-04');
  const plain = extractPlainText({ value: ['弧', 5.9] });
  assert.equal(plain, '弧 5.9');
});

test('sdk re-exports renderCad / profilePdf / renderPdf without replacing sync probePythonRuntime', () => {
  for (const fn of [renderCad, profilePdf, renderPdf]) {
    assert.equal(typeof fn, 'function');
  }

  // probePythonRuntime must stay the synchronous sdk.mjs version (render-cad.mjs has a same-named async one).
  let probed;
  assert.doesNotThrow(() => {
    probed = probePythonRuntime();
  });
  assert.equal(typeof probed?.then, 'undefined', 'probePythonRuntime must not return a Promise');
  assert.deepEqual(
    Object.keys(probed).sort(),
    ['hasPython', 'hasUv', 'pythonBin', 'pythonVersion', 'uvVersion'],
  );
});

test('probePythonRuntime returns a stable shape without throwing', () => {
  let result;
  assert.doesNotThrow(() => {
    result = probePythonRuntime();
  });
  assert.deepEqual(
    Object.keys(result).sort(),
    ['hasPython', 'hasUv', 'pythonBin', 'pythonVersion', 'uvVersion'],
  );
  assert.equal(typeof result.hasUv, 'boolean');
  assert.equal(typeof result.hasPython, 'boolean');
  assert.ok(result.uvVersion === null || typeof result.uvVersion === 'string');
  assert.ok(result.pythonBin === null || result.pythonBin === 'python3' || result.pythonBin === 'python');
  assert.ok(result.pythonVersion === null || /^\d+\.\d+/.test(result.pythonVersion));
  if (result.hasUv) {
    assert.equal(typeof result.uvVersion, 'string');
  } else {
    assert.equal(result.uvVersion, null);
  }
  if (result.hasPython) {
    assert.equal(typeof result.pythonBin, 'string');
    assert.equal(typeof result.pythonVersion, 'string');
  } else {
    assert.equal(result.pythonBin, null);
    assert.equal(result.pythonVersion, null);
  }
});
