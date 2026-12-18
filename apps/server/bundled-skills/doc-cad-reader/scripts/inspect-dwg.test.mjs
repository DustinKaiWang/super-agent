import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseDxfBuffer, cleanCadText, computeBbox } from './_dxf-parser.mjs';
import { run, main } from './inspect-dwg.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(SCRIPT_DIR, 'inspect-dwg.mjs');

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
  push(9, '$DWGCODEPAGE');
  push(3, 'ANSI_936');
  push(9, '$EXTMIN');
  push(10, '0');
  push(20, '0');
  push(30, '0');
  push(9, '$EXTMAX');
  push(10, '1200');
  push(20, '700');
  push(30, '0');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'TABLES');
  push(0, 'TABLE');
  push(2, 'LAYER');
  const layer = (name, color, flags = 0) => {
    push(0, 'LAYER');
    push(2, name);
    push(70, String(flags));
    push(62, String(color));
    push(6, 'CONTINUOUS');
  };
  layer('0', 7);
  layer('WALL', 1);
  layer('TEXT', 3);
  layer('DIM', 2);
  layer('TITLE', 5, 1);
  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'BLOCKS');
  push(0, 'BLOCK');
  push(2, '图签A');
  push(70, '0');
  push(10, '0');
  push(20, '0');
  entity('LINE', [[8, '0'], [10, '0'], [20, '0'], [11, '1'], [21, '0']]);
  entity('ATTDEF', [[8, '0'], [1, ''], [2, '图号'], [10, '0'], [20, '0']]);
  push(0, 'ENDBLK');
  push(0, 'BLOCK');
  push(2, '明细表');
  push(70, '0');
  push(10, '0');
  push(20, '0');
  for (let i = 0; i < 3; i += 1) {
    entity('LINE', [[8, '0'], [10, '0'], [20, '0'], [11, '5'], [21, '0']]);
  }
  push(0, 'ENDBLK');
  push(0, 'ENDSEC');

  push(0, 'SECTION');
  push(2, 'ENTITIES');
  entity('MTEXT', [
    [8, 'TEXT'],
    [10, '10'],
    [20, '20'],
    [40, '5'],
    [71, '1'],
    [3, '{\\fSimSun|b0|i0;首层平面图}\\P'],
    [1, '%%c100 %%d30 %%p0.5'],
  ]);
  entity('TEXT', [[8, 'TEXT'], [10, '100'], [20, '50'], [40, '3'], [1, '房间A %%d']]);
  entity('INSERT', [[8, 'TITLE'], [2, '图签A'], [66, '1'], [10, '500'], [20, '0'], [50, '0']]);
  entity('ATTRIB', [[8, 'TITLE'], [10, '510'], [20, '10'], [40, '2.5'], [1, 'A-01'], [2, '图号']]);
  entity('ATTRIB', [[10, '510'], [20, '30'], [40, '2.5'], [1, '张三'], [2, '设计']]);
  push(0, 'SEQEND');
  entity('DIMENSION', [
    [8, 'DIM'],
    [2, '*D1'],
    [1, '<>'],
    [42, '3600'],
    [10, '0'],
    [20, '0'],
    [11, '500'],
    [21, '-40'],
    [13, '0'],
    [23, '0'],
    [14, '1000'],
    [24, '0'],
    [70, '0'],
  ]);
  entity('LINE', [[8, 'WALL'], [10, '0'], [20, '0'], [11, '1000'], [21, '0']]);
  entity('LINE', [[8, 'WALL'], [10, '1000'], [20, '0'], [11, '1000'], [21, '600']]);
  entity('LWPOLYLINE', [
    [8, 'WALL'],
    [90, '4'],
    [70, '1'],
    [10, '0'],
    [20, '0'],
    [10, '1000'],
    [20, '0'],
    [10, '1000'],
    [20, '600'],
    [10, '0'],
    [20, '600'],
  ]);
  entity('CIRCLE', [[8, 'WALL'], [10, '500'], [20, '300'], [40, '100']]);
  entity('ARC', [[8, 'WALL'], [10, '500'], [20, '300'], [40, '150'], [50, '0'], [51, '90']]);
  entity('POLYLINE', [[8, 'WALL'], [70, '0'], [10, '0'], [20, '0']]);
  entity('VERTEX', [[8, 'WALL'], [10, '0'], [20, '0']]);
  entity('VERTEX', [[8, 'WALL'], [10, '0'], [20, '300']]);
  push(0, 'SEQEND');
  entity('HATCH', [[8, 'WALL'], [10, '0'], [20, '0']]);
  push(0, 'ENDSEC');
  push(0, 'EOF');

  return `${lines.join('\r\n')}\r\n`;
}

const SYNTHETIC_DXF = buildSyntheticDxf();

function makeTempDir(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-cad-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

test('cleanCadText strips AutoCAD formatting and converts CAD symbols', () => {
  assert.equal(
    cleanCadText('{\\fSimSun|b0|i0|c134|p2;首层平面图}\\P第二行 %%c100 %%d30 %%p0.5'),
    '首层平面图\n第二行 ∅100 °30 ±0.5',
  );
  assert.equal(cleanCadText('\\H2.5x;高度\\C1;红色\\W0.8;窄\\A1;角'), '高度红色窄角');
  assert.equal(cleanCadText('\\S1^2; 面积\\~100%%%'), '1/2 面积 100%');
  assert.equal(cleanCadText('A\\{B\\}C'), 'A{B}C');
  assert.equal(cleanCadText('\\U+4E2D\\U+6587'), '中文');
  assert.equal(cleanCadText('第一行\\P第二行'), '第一行\n第二行');
  assert.equal(cleanCadText(null), '');
});

test('parseDxfBuffer parses header, layers, blocks, texts, attribs, dimensions and geometry', () => {
  const model = parseDxfBuffer(Buffer.from(SYNTHETIC_DXF, 'utf8'));
  assert.equal(model.format, 'dxf');
  assert.equal(model.engine, 'dxf-native');
  assert.equal(model.header.acadVersion, 'AC1027');
  assert.equal(model.header.insunits, 4);
  assert.equal(model.header.units, 'millimeters');
  assert.deepEqual(model.bbox, { minX: 0, minY: 0, maxX: 1000, maxY: 600 });
  assert.deepEqual(computeBbox(model.geometry), model.bbox);
  assert.deepEqual(model.counts, {
    entities: 13,
    texts: 2,
    attribs: 2,
    dimensions: 1,
    geometry: 6,
  });

  const titleLayer = model.layers.find((layer) => layer.name === 'TITLE');
  assert.equal(titleLayer.frozen, true);
  assert.equal(titleLayer.color, 5);
  const wallLayer = model.layers.find((layer) => layer.name === 'WALL');
  assert.equal(wallLayer.off, false);

  assert.equal(model.texts[0].kind, 'mtext');
  assert.equal(model.texts[0].text, '首层平面图\n∅100 °30 ±0.5');
  assert.equal(model.texts[1].text, '房间A °');
  assert.equal(model.attribs[0].tag, '图号');
  assert.equal(model.attribs[0].block, '图签A');
  assert.equal(model.attribs[1].layer, 'TITLE');
  assert.equal(model.dimensions[0].text, '3600');
  assert.equal(model.dimensions[0].measurement, 3600);

  const lwpolyline = model.geometry.find((item) => item.type === 'LWPOLYLINE');
  assert.equal(lwpolyline.points.length, 4);
  assert.equal(lwpolyline.closed, true);
  const polyline = model.geometry.find((item) => item.type === 'POLYLINE');
  assert.deepEqual(polyline.points, [[0, 0], [0, 300]]);
  const circle = model.geometry.find((item) => item.type === 'CIRCLE');
  assert.equal(circle.radius, 100);
});

test('computeBbox handles arcs and circles', () => {
  const arcBbox = computeBbox([{ type: 'ARC', cx: 10, cy: 20, radius: 5, startAngle: 0, endAngle: 90 }]);
  assert.ok(Math.abs(arcBbox.minX - 10) < 1e-9);
  assert.ok(Math.abs(arcBbox.minY - 20) < 1e-9);
  assert.ok(Math.abs(arcBbox.maxX - 15) < 1e-9);
  assert.ok(Math.abs(arcBbox.maxY - 25) < 1e-9);
  const circleBbox = computeBbox([{ type: 'CIRCLE', cx: 0, cy: 0, radius: 3 }]);
  assert.deepEqual(circleBbox, { minX: -3, minY: -3, maxX: 3, maxY: 3 });
  assert.equal(computeBbox([]), null);
});

test('summary command returns compact overview with top layers and blocks', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const summary = await run(['summary', path.join(dir, 'plan.dxf')]);

  assert.equal(summary.error, undefined);
  assert.equal(summary.format, 'dxf');
  assert.equal(summary.engine, 'dxf-native');
  assert.equal(summary.acadVersion, 'AC1027');
  assert.equal(summary.units, 'millimeters');
  assert.deepEqual(summary.bbox, { minX: 0, minY: 0, maxX: 1000, maxY: 600 });
  assert.equal(summary.layerCount, 5);
  assert.equal(summary.layers[0].name, 'WALL');
  assert.equal(summary.layers[0].entityCount, 7);
  assert.equal(summary.layers[0].textCount, 0);
  assert.equal(summary.layers[0].color, 1);
  assert.equal(summary.layers[1].name, 'TITLE');
  assert.equal(summary.layers[1].textCount, 2);
  assert.equal(summary.topBlocks[0].name, '明细表');
  assert.equal(summary.topBlocks[0].entityCount, 3);
  assert.ok(summary.topBlocks.some((block) => block.name === '图签A' && block.entityCount === 2));
  assert.deepEqual(summary.counts, {
    entities: 13,
    texts: 2,
    attribs: 2,
    dimensions: 1,
    geometry: 6,
  });
  assert.ok(JSON.stringify(summary).length < 3072);
});

test('text command returns ordered texts, attribs and dimensions with filters and pagination', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const file = path.join(dir, 'plan.dxf');

  const all = await run(['text', file]);
  assert.equal(all.total, 5);
  assert.equal(all.returned, 5);
  assert.equal(all.hasMore, false);
  assert.deepEqual(all.items.map((item) => item.kind), ['mtext', 'text', 'attrib', 'attrib', 'dimension']);
  assert.equal(all.items[0].text, '首层平面图\n∅100 °30 ±0.5');
  assert.equal(all.items[0].layer, 'TEXT');
  assert.equal(all.items[0].x, 10);
  assert.equal(all.items[0].y, 20);
  assert.equal(all.items[0].block, null);
  assert.equal(all.items[0].tag, null);
  assert.equal(all.items[2].text, 'A-01');
  assert.equal(all.items[2].block, '图签A');
  assert.equal(all.items[2].tag, '图号');
  assert.equal(all.items[3].text, '张三');
  assert.equal(all.items[3].layer, 'TITLE');
  assert.equal(all.items[4].text, '3600');
  assert.equal(all.items[4].measurement, 3600);

  const layerOnly = await run(['text', file, '--layer', 'text']);
  assert.equal(layerOnly.total, 2);
  assert.ok(layerOnly.items.every((item) => item.layer === 'TEXT'));

  const blockOnly = await run(['text', file, '--block', '图签A']);
  assert.equal(blockOnly.total, 2);
  assert.deepEqual(blockOnly.items.map((item) => item.tag), ['图号', '设计']);

  const keyword = await run(['text', file, '--query', '平面']);
  assert.equal(keyword.total, 1);
  assert.equal(keyword.items[0].kind, 'mtext');

  const page = await run(['text', file, '--offset', '2', '--limit', '2']);
  assert.equal(page.total, 5);
  assert.equal(page.returned, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map((item) => item.tag), ['图号', '设计']);

  const lastPage = await run(['text', file, '--offset', '4', '--limit', '2']);
  assert.equal(lastPage.returned, 1);
  assert.equal(lastPage.hasMore, false);
});

test('query command filters by layer, bbox, block and entity type', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const file = path.join(dir, 'plan.dxf');

  const wallLines = await run(['query', file, '--layer', 'WALL', '--type', 'line']);
  assert.equal(wallLines.total, 2);
  assert.ok(wallLines.items.every((item) => item.type === 'LINE' && item.layer === 'WALL'));
  assert.deepEqual(wallLines.items[0], { type: 'LINE', layer: 'WALL', x1: 0, y1: 0, x2: 1000, y2: 0 });

  const circles = await run(['query', file, '--type', 'CIRCLE', '--bbox', '450,250,550,350']);
  assert.equal(circles.total, 1);
  assert.equal(circles.items[0].radius, 100);
  assert.equal(circles.items[0].x, 500);
  assert.equal(circles.items[0].y, 300);

  const outside = await run(['query', file, '--type', 'CIRCLE', '--bbox', '0,0,50,50']);
  assert.equal(outside.total, 0);
  assert.equal(outside.returned, 0);

  const blockItems = await run(['query', file, '--block', '图签A']);
  assert.equal(blockItems.total, 3);
  assert.ok(blockItems.items.some((item) => item.type === 'INSERT' && item.name === '图签A'));
  assert.equal(blockItems.items.filter((item) => item.type === 'ATTRIB').length, 2);

  const limited = await run(['query', file, '--layer', 'WALL', '--limit', '2']);
  assert.equal(limited.returned, 2);
  assert.equal(limited.hasMore, true);
});

test('render command writes a valid SVG with vector geometry, text and Y-axis flip', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const file = path.join(dir, 'plan.dxf');
  const outPath = path.join(dir, 'out', 'plan.svg');

  const result = await run(['render', file, '--out', outPath, '--width', '800', '--height', '600']);
  assert.equal(result.outPath, path.resolve(outPath));
  assert.equal(result.width, 800);
  assert.equal(result.height, 600);
  assert.equal(result.renderedEntities, 11);
  assert.deepEqual(result.bbox, { minX: -20, minY: -12, maxX: 1020, maxY: 612 });

  const svg = fs.readFileSync(outPath, 'utf8');
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('<line'));
  assert.ok(svg.includes('<polyline'));
  assert.ok(svg.includes('<circle'));
  assert.ok(svg.includes('<path'));
  assert.ok(svg.includes('<text'));
  assert.ok(svg.includes('首层平面图'));
  assert.ok(svg.includes('∅100 °30 ±0.5'));
  assert.ok(svg.includes('viewBox="-20 -612 1040 624"'));
  assert.ok(svg.includes('y2="-600"'));
  assert.ok(svg.includes('stroke="#c62828"'));

  const layerOut = path.join(dir, 'wall.svg');
  const wallResult = await run(['render', file, '--out', layerOut, '--layer', 'WALL']);
  assert.equal(wallResult.renderedEntities, 6);
  const wallSvg = fs.readFileSync(layerOut, 'utf8');
  assert.ok(wallSvg.includes('<line'));
  assert.ok(!wallSvg.includes('<text'));

  const bboxOut = path.join(dir, 'bbox.svg');
  const bboxResult = await run(['render', file, '--out', bboxOut, '--bbox', '400,200,600,400']);
  assert.deepEqual(bboxResult.bbox, { minX: 400, minY: 200, maxX: 600, maxY: 400 });
  const bboxSvg = fs.readFileSync(bboxOut, 'utf8');
  assert.ok(bboxSvg.includes('viewBox="400 -400 200 200"'));
  assert.ok(bboxSvg.includes('<circle'));
  assert.ok(bboxSvg.includes('<path'));
});

test('GB18030 fallback decodes legacy ANSI_936 drawings and UTF-8 BOM is handled', async (t) => {
  const head = '0\r\nSECTION\r\n2\r\nHEADER\r\n9\r\n$ACADVER\r\n1\r\nAC1021\r\n9\r\n$DWGCODEPAGE\r\n3\r\nANSI_936\r\n0\r\nENDSEC\r\n0\r\nSECTION\r\n2\r\nENTITIES\r\n0\r\nMTEXT\r\n8\r\n0\r\n10\r\n0\r\n20\r\n0\r\n40\r\n5\r\n3\r\n';
  const mid = '\\P\r\n1\r\n';
  const tail = '\r\n0\r\nENDSEC\r\n0\r\nEOF\r\n';
  const gbkDrawing = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xcd, 0xbc, 0xd6, 0xbd]); // 中文图纸
  const gbkMeasure = Buffer.from([0xb2, 0xe2, 0xc1, 0xbf]); // 测量
  const gbkDxf = Buffer.concat([
    Buffer.from(head, 'ascii'),
    gbkDrawing,
    Buffer.from(mid, 'ascii'),
    gbkMeasure,
    Buffer.from(tail, 'ascii'),
  ]);

  const decoded = parseDxfBuffer(gbkDxf);
  assert.equal(decoded.texts.length, 1);
  assert.equal(decoded.texts[0].text, '中文图纸\n测量');

  const dir = makeTempDir(t, { 'legacy.dxf': gbkDxf });
  const file = path.join(dir, 'legacy.dxf');
  const summary = await run(['summary', file]);
  assert.equal(summary.acadVersion, 'AC1021');
  const textResult = await run(['text', file]);
  assert.equal(textResult.total, 1);
  assert.equal(textResult.items[0].text, '中文图纸\n测量');

  const bomDxf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SYNTHETIC_DXF, 'utf8')]);
  const bomModel = parseDxfBuffer(bomDxf);
  assert.equal(bomModel.texts[0].text, '首层平面图\n∅100 °30 ±0.5');
});

test('DWG without WASM or ODA returns actionable structured diagnostics', async (t) => {
  const dir = makeTempDir(t, { 'drawing.dwg': Buffer.from('AC1027 fake dwg payload') });
  const dwgPath = path.join(dir, 'drawing.dwg');

  const result = await run(['summary', dwgPath], {
    loadLibredwg: async () => null,
    findOdaConverter: async () => null,
  });
  assert.equal(result.error, 'DWG_BACKEND_UNAVAILABLE');
  assert.equal(result.format, 'dwg');
  assert.match(result.message, /DWG/i);
  assert.deepEqual(result.attempts.map((attempt) => attempt.engine), ['libredwg-wasm', 'oda-dxf']);
  assert.ok(result.attempts.every((attempt) => attempt.status === 'unavailable'));
  assert.ok(result.howToFix.some((line) => line.includes('@mlightcad/libredwg-web')));
  assert.ok(result.howToFix.some((line) => line.includes('ODA_FILE_CONVERTER')));
  assert.ok(result.howToFix.some((line) => /DXF/i.test(line)));

  const throwing = await run(['summary', dwgPath], {
    loadLibredwg: async () => {
      throw new Error('wasm decoder exploded');
    },
    findOdaConverter: async () => null,
  });
  assert.equal(throwing.error, 'DWG_BACKEND_UNAVAILABLE');
  assert.match(throwing.attempts[0].detail, /wasm decoder exploded/);
});

test('DWG falls back to a mock ODAFileConverter and cleans up temp files', async (t) => {
  const dir = makeTempDir(t, { 'drawing.dwg': Buffer.from('AC1027 fake dwg payload') });
  const dwgPath = path.join(dir, 'drawing.dwg');
  let captured = null;

  const mockOdaConverter = async ({ inDir, outDir, fileName }) => {
    captured = { inDir, outDir, fileName };
    assert.ok(fs.existsSync(path.join(inDir, fileName)));
    fs.writeFileSync(path.join(outDir, `${path.parse(fileName).name}.dxf`), SYNTHETIC_DXF, 'utf8');
  };

  const result = await run(['summary', dwgPath], {
    loadLibredwg: async () => null,
    odaConverter: mockOdaConverter,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.format, 'dwg');
  assert.equal(result.engine, 'oda-dxf');
  assert.equal(result.acadVersion, 'AC1027');
  assert.equal(result.layerCount, 5);
  assert.equal(result.counts.geometry, 6);
  assert.ok(captured);
  assert.equal(captured.fileName, 'drawing.dwg');
  assert.equal(fs.existsSync(captured.inDir), false);
  assert.equal(fs.existsSync(captured.outDir), false);
});

test('DWG uses mocked libredwg WASM output mapped to the unified model', async (t) => {
  const dir = makeTempDir(t, { 'drawing.dwg': Buffer.from('AC1032 fake dwg payload') });
  const dwgPath = path.join(dir, 'drawing.dwg');
  const fakeLibredwg = {
    parseDwg: async () => ({
      header: { acadVersion: 'AC1032', insunits: 4 },
      layers: [{ name: '0', color: 7 }, { name: 'A-WALL', color: 1 }],
      blocks: [{ name: 'TITLE', entities: [{}, {}] }],
      entities: [
        { type: 'LINE', layer: 'A-WALL', start: { x: 0, y: 0 }, end: { x: 10, y: 5 } },
        { type: 'MTEXT', layer: '0', ins_pt: { x: 1, y: 2 }, height: 1, text: '{\\fSimSun;中文}\\P第二行' },
        {
          type: 'INSERT',
          layer: '0',
          ins_pt: { x: 3, y: 4 },
          block: { name: 'TITLE' },
          attribs: [{ tag: '图号', text_value: 'A-01', ins_pt: { x: 3.5, y: 4.5 } }],
        },
      ],
    }),
  };

  const summary = await run(['summary', dwgPath], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(summary.error, undefined);
  assert.equal(summary.format, 'dwg');
  assert.equal(summary.engine, 'libredwg-wasm');
  assert.equal(summary.acadVersion, 'AC1032');
  assert.equal(summary.units, 'millimeters');
  assert.deepEqual(summary.bbox, { minX: 0, minY: 0, maxX: 10, maxY: 5 });
  assert.equal(summary.topBlocks[0].name, 'TITLE');
  assert.equal(summary.topBlocks[0].entityCount, 2);
  assert.equal(summary.counts.texts, 1);
  assert.equal(summary.counts.attribs, 1);
  assert.equal(summary.counts.geometry, 1);

  const textResult = await run(['text', dwgPath], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(textResult.total, 2);
  assert.equal(textResult.items[0].kind, 'mtext');
  assert.equal(textResult.items[0].text, '中文\n第二行');
  assert.equal(textResult.items[1].kind, 'attrib');
  assert.equal(textResult.items[1].tag, '图号');
  assert.equal(textResult.items[1].text, 'A-01');
  assert.equal(textResult.items[1].block, 'TITLE');
});

test('DWG supports the native @mlightcad/libredwg-web create/read/convert/free API', async (t) => {
  const dir = makeTempDir(t, { 'native.dwg': Buffer.from('AC1032 fake native dwg payload') });
  const dwgPath = path.join(dir, 'native.dwg');
  const calls = { readType: null, readIsArrayBuffer: false, convertedPointer: null, freedPointer: null };

  const fakeDb = {
    header: {
      ACADVER: 'AC1032',
      DWGCODEPAGE: 'ANSI_936',
      INSUNITS: 4,
      EXTMIN: { x: 0, y: 0, z: 0 },
      EXTMAX: { x: 1000, y: 600, z: 0 },
    },
    tables: {
      LAYER: {
        entries: [
          { name: '0', colorIndex: 7, color: 0xffffff, standardFlag: 0, off: false, frozen: false, locked: false },
          { name: 'A-WALL', colorIndex: 1, color: 0xff0000, standardFlag: 0, off: false, frozen: false, locked: false },
          { name: 'A-TEXT', colorIndex: 3, color: 0x00ff00, standardFlag: 1, off: true, frozen: true, locked: false },
        ],
      },
      BLOCK_RECORD: {
        entries: [
          { name: 'TITLE', entities: [{}, {}] },
          { name: '*Model_Space', entities: [] },
        ],
      },
    },
    entities: [
      {
        type: 'TEXT',
        layer: 'A-TEXT',
        handle: '1',
        text: '房间A',
        startPoint: { x: 10, y: 20 },
        textHeight: 2.5,
        rotation: Math.PI / 2,
      },
      {
        type: 'MTEXT',
        layer: 'A-TEXT',
        handle: '2',
        insertionPoint: { x: 30, y: 40, z: 0 },
        textHeight: 3,
        rectWidth: 50,
        text: '{\\fSimSun;中文}\\P%%c100',
        rotation: Math.PI,
      },
      {
        type: 'INSERT',
        layer: '0',
        handle: '3',
        name: 'TITLE',
        insertionPoint: { x: 100, y: 100, z: 0 },
        rotation: Math.PI / 4,
        attribs: [
          {
            type: 'ATTRIB',
            layer: '0',
            handle: 'A1',
            tag: '图号',
            text: { text: 'A-01', startPoint: { x: 110, y: 105 }, textHeight: 2, rotation: Math.PI / 6 },
          },
        ],
      },
      {
        type: 'ATTRIB',
        layer: '0',
        handle: 'A1',
        tag: '图号',
        text: { text: 'A-01', startPoint: { x: 110, y: 105 }, textHeight: 2, rotation: Math.PI / 6 },
      },
      {
        type: 'DIMENSION',
        layer: 'A-DIM',
        handle: '4',
        name: '*D1',
        text: '',
        measurement: 3600,
        textPoint: { x: 500, y: 50 },
        rotationAngle: Math.PI / 2,
      },
      { type: 'LINE', layer: 'A-WALL', handle: '5', startPoint: { x: 0, y: 0, z: 0 }, endPoint: { x: 1000, y: 0, z: 0 } },
      {
        type: 'LWPOLYLINE',
        layer: 'A-WALL',
        handle: '6',
        flag: 0x200,
        vertices: [
          { x: 0, y: 0, bulge: 0 },
          { x: 100, y: 0, bulge: 0 },
          { x: 100, y: 50, bulge: 0 },
        ],
      },
      {
        type: 'POLYLINE2D',
        layer: 'A-WALL',
        handle: '7',
        flag: 1,
        vertices: [{ x: 0, y: 0, bulge: 0 }, { x: 0, y: 100, bulge: 0 }],
      },
      { type: 'CIRCLE', layer: 'A-WALL', handle: '8', center: { x: 500, y: 300, z: 0 }, radius: 100 },
      {
        type: 'ARC',
        layer: 'A-WALL',
        handle: '9',
        center: { x: 500, y: 300, z: 0 },
        radius: 150,
        startAngle: 0,
        endAngle: Math.PI / 2,
      },
    ],
  };

  class FakeLibreDwg {
    static async create() {
      return new FakeLibreDwg();
    }

    dwg_read_data(data, fileType) {
      calls.readIsArrayBuffer = data instanceof ArrayBuffer;
      calls.readType = fileType;
      return 42;
    }

    convert(pointer) {
      calls.convertedPointer = pointer;
      return fakeDb;
    }

    dwg_free(pointer) {
      calls.freedPointer = pointer;
    }
  }

  const fakeLibredwg = { LibreDwg: FakeLibreDwg, Dwg_File_Type: { DWG: 0, DXF: 1 } };
  const summary = await run(['summary', dwgPath], { loadLibredwg: async () => fakeLibredwg });

  assert.equal(summary.error, undefined);
  assert.equal(summary.engine, 'libredwg-wasm');
  assert.equal(summary.acadVersion, 'AC1032');
  assert.equal(summary.units, 'millimeters');
  assert.equal(calls.readIsArrayBuffer, true);
  assert.equal(calls.readType, 0);
  assert.equal(calls.convertedPointer, 42);
  assert.equal(calls.freedPointer, 42);
  assert.deepEqual(summary.topBlocks[0], { name: 'TITLE', entityCount: 2 });
  assert.equal(summary.counts.entities, 10);
  assert.equal(summary.counts.texts, 2);
  assert.equal(summary.counts.attribs, 1);
  assert.equal(summary.counts.dimensions, 1);
  assert.equal(summary.counts.geometry, 5);
  assert.equal(summary.counts.inserts, undefined);
  assert.deepEqual(summary.bbox, { minX: 0, minY: 0, maxX: 1000, maxY: 450 });

  const layers = Object.fromEntries(summary.layers.map((item) => [item.name, item]));
  assert.equal(layers['A-WALL'].color, 1);
  assert.equal(layers['A-TEXT'].color, 3);
  assert.equal(layers['A-TEXT'].entityCount, 2);
  assert.equal(layers['A-TEXT'].textCount, 2);

  const textResult = await run(['text', dwgPath], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(textResult.total, 4);
  assert.deepEqual(textResult.items.map((item) => item.kind), ['text', 'mtext', 'attrib', 'dimension']);
  assert.equal(textResult.items[0].text, '房间A');
  assert.equal(textResult.items[0].height, 2.5);
  assert.equal(textResult.items[1].text, '中文\n∅100');
  assert.equal(textResult.items[1].height, 3);
  assert.equal(textResult.items[2].tag, '图号');
  assert.equal(textResult.items[2].text, 'A-01');
  assert.equal(textResult.items[2].block, 'TITLE');
  assert.equal(textResult.items[3].text, '3600');
  assert.equal(textResult.items[3].block, '*D1');

  const lwResult = await run(['query', dwgPath, '--type', 'LWPOLYLINE'], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(lwResult.items[0].closed, true);
  const polyResult = await run(['query', dwgPath, '--type', 'POLYLINE'], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(polyResult.items[0].closed, true);
  assert.deepEqual(polyResult.items[0].points, [[0, 0], [0, 100]]);
  const arcResult = await run(['query', dwgPath, '--type', 'ARC'], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(arcResult.items[0].startAngle, 0);
  assert.equal(arcResult.items[0].endAngle, 90);

  const svgPath = path.join(dir, 'native.svg');
  const renderResult = await run(['render', dwgPath, '--out', svgPath], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(renderResult.error, undefined);
  const svg = fs.readFileSync(svgPath, 'utf8');
  assert.match(svg, /rotate\(-90 /);
  assert.match(svg, /rotate\(-180 /);
});

test('CLI entry point supports --help and exits cleanly, and main() is injectable', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const file = path.join(dir, 'plan.dxf');

  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /summary/);
  assert.match(help.stdout, /ODAFileConverter/);

  const cliSummary = spawnSync(process.execPath, [SCRIPT_PATH, 'summary', file], { encoding: 'utf8' });
  assert.equal(cliSummary.status, 0);
  const parsedSummary = JSON.parse(cliSummary.stdout);
  assert.equal(parsedSummary.format, 'dxf');
  assert.equal(parsedSummary.layerCount, 5);

  let capturedStdout = '';
  let capturedExitCode = null;
  const mainResult = await main(['summary', file], {
    writeStdout: (chunk) => {
      capturedStdout += chunk;
    },
    setExitCode: (code) => {
      capturedExitCode = code;
    },
  });
  assert.equal(mainResult.exitCode, 0);
  assert.equal(capturedExitCode, 0);
  assert.equal(JSON.parse(capturedStdout).engine, 'dxf-native');
});
