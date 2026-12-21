import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseDxfBuffer, cleanCadText, computeBbox } from './_dxf-parser.mjs';
import {
  run,
  main,
  ACAD_VERSION_MAGIC,
  describeAcadVersion,
  parseAcadVersionMagic,
  inspectDwgHeader,
  buildMergedAttribItems,
  loadCadDatabase,
} from './inspect-dwg.mjs';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-inspector-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function buildAttribDxf(instances) {
  const lines = [];
  const push = (code, value) => lines.push(String(code), String(value));
  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1027');
  push(0, 'ENDSEC');
  push(0, 'SECTION');
  push(2, 'ENTITIES');
  for (const instance of instances) {
    push(0, 'INSERT');
    push(8, instance.layer ?? 'TITLE');
    push(2, instance.block ?? '图签A');
    push(66, '1');
    push(10, String(instance.x ?? 0));
    push(20, String(instance.y ?? 0));
    for (const attrib of instance.attribs ?? []) {
      push(0, 'ATTRIB');
      push(8, attrib.layer ?? instance.layer ?? 'TITLE');
      push(10, String(attrib.x ?? ((instance.x ?? 0) + 10)));
      push(20, String(attrib.y ?? 10));
      push(40, String(attrib.height ?? 2.5));
      push(1, attrib.text);
      push(2, attrib.tag ?? '属性');
    }
    push(0, 'SEQEND');
  }
  push(0, 'ENDSEC');
  push(0, 'EOF');
  return `${lines.join('\r\n')}\r\n`;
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


test('DWG header magic parsing maps AC10xx prefixes to readable AutoCAD versions', () => {
  assert.equal(describeAcadVersion('ac1027'), 'AutoCAD 2013');
  assert.equal(describeAcadVersion('AC1032'), 'AutoCAD 2018');
  assert.equal(describeAcadVersion('AC1099'), null);
  assert.equal(describeAcadVersion(null), null);
  assert.ok(Object.keys(ACAD_VERSION_MAGIC).includes('AC1015'));

  const parsed = parseAcadVersionMagic(Buffer.from('AC1027 rest of the dwg payload', 'latin1'));
  assert.deepEqual(parsed, { magic: 'AC1027', acadVersion: 'AC1027', acadVersionName: 'AutoCAD 2013' });
  assert.equal(parseAcadVersionMagic(Buffer.from('AC10', 'latin1')), null);
  assert.equal(parseAcadVersionMagic(Buffer.from('notadwg', 'latin1')), null);

  const okHeader = inspectDwgHeader(Buffer.from('AC1032 payload', 'latin1'));
  assert.equal(okHeader.ok, true);
  assert.equal(okHeader.acadVersionName, 'AutoCAD 2018');

  const dxfTextHeader = inspectDwgHeader(Buffer.from('0\r\nSECTION\r\n2\r\nENTITIES\r\n', 'latin1'));
  assert.equal(dxfTextHeader.ok, false);
  assert.equal(dxfTextHeader.looksLikeDxfText, true);
  assert.equal(dxfTextHeader.printableMagic, '0\r\nSEC'.replace(/\r/g, '.').replace(/\n/g, '.'));

  const binaryHeader = inspectDwgHeader(Buffer.from([0x00, 0xff, 0x13, 0x37, 0x42, 0x01]));
  assert.equal(binaryHeader.ok, false);
  assert.equal(binaryHeader.looksLikeDxfText, false);
  assert.equal(inspectDwgHeader(Buffer.alloc(0)).bytes, 0);
});

test('DWG with an invalid header is rejected before any decoder is invoked', async (t) => {
  const dir = makeTempDir(t, {
    'garbage.dwg': Buffer.from('AC10', 'latin1'),
    'fake-text.dwg': Buffer.from('0\r\nSECTION\r\n2\r\nENTITIES\r\n0\r\nEOF\r\n', 'latin1'),
  });
  let decoderCalls = 0;
  const countingLibredwg = async () => {
    decoderCalls += 1;
    return null;
  };

  for (const name of ['garbage.dwg', 'fake-text.dwg']) {
    const result = await run(['summary', path.join(dir, name)], { loadLibredwg: countingLibredwg });
    assert.equal(result.error, 'DWG_INVALID_HEADER');
    assert.equal(result.format, 'dwg');
    assert.match(result.message, /AC10\d\d/);
    assert.ok(Array.isArray(result.expectedMagic) && result.expectedMagic.includes('AC1027'));
    assert.ok(result.howToFix.some((line) => /\.dxf/i.test(line)));
  }
  assert.equal(decoderCalls, 0, 'decoders must not run for files without a valid DWG magic');
  const textDwg = await run(['summary', path.join(dir, 'fake-text.dwg')], { loadLibredwg: countingLibredwg });
  assert.equal(textDwg.looksLikeDxfText, true);
  assert.match(textDwg.message, /ASCII DXF/);
});

test('DWG header magic fills acadVersion when the decoder omits it', async (t) => {
  const dir = makeTempDir(t, { 'plan.dwg': Buffer.from('AC1027 fake dwg payload', 'latin1') });
  const dwgPath = path.join(dir, 'plan.dwg');
  const fakeLibredwg = {
    parseDwg: async () => ({
      header: { insunits: 4 },
      layers: [{ name: '0', color: 7 }],
      blocks: [],
      entities: [{ type: 'LINE', layer: '0', start: { x: 0, y: 0 }, end: { x: 10, y: 0 } }],
    }),
  };

  const summary = await run(['summary', dwgPath], { loadLibredwg: async () => fakeLibredwg });
  assert.equal(summary.error, undefined);
  assert.equal(summary.acadVersion, 'AC1027');
  assert.equal(summary.acadVersionName, 'AutoCAD 2013');
});

test('render --dry-run validates the SVG in memory without writing files', async (t) => {
  const dir = makeTempDir(t, { 'plan.dxf': SYNTHETIC_DXF });
  const file = path.join(dir, 'plan.dxf');
  const outPath = path.join(dir, 'dry', 'should-not-exist.svg');

  const dry = await run(['render', file, '--dry-run', '--layer', 'WALL', '--out', outPath]);
  assert.equal(dry.error, undefined);
  assert.equal(dry.dryRun, true);
  assert.ok(dry.bytes > 0);
  assert.equal(dry.elementCount, 6);
  assert.match(dry.viewBox, /^-?\d/);
  assert.equal(fs.existsSync(outPath), false);
  assert.equal(fs.existsSync(path.dirname(outPath)), false);

  const noOut = await run(['render', file, '--dry-run']);
  assert.equal(noOut.dryRun, true);
  assert.ok(noOut.elementCount > 0);

  const missingOut = await run(['render', file]);
  assert.equal(missingOut.error, 'USAGE');
  assert.match(missingOut.message, /--dry-run/);
});

test('text --query matches split ATTRIBs merged back into one label', async (t) => {
  const lines = [];
  const push = (code, value) => lines.push(String(code), String(value));
  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1027');
  push(0, 'ENDSEC');
  push(0, 'SECTION');
  push(2, 'ENTITIES');
  push(0, 'INSERT');
  push(8, 'TITLE');
  push(2, '图签A');
  push(66, '1');
  push(10, '500');
  push(20, '0');
  const attrib = (y, text, tag) => {
    push(0, 'ATTRIB');
    for (const [code, value] of [[8, 'TITLE'], [10, '10'], [20, y], [40, '2.5'], [1, text], [2, tag]]) push(code, value);
  };
  attrib('10', 'MT', '图号');
  attrib('20', '12', '编号');
  push(0, 'SEQEND');
  push(0, 'ENDSEC');
  push(0, 'EOF');
  const dir = makeTempDir(t, { 'split.dxf': `${lines.join('\r\n')}\r\n` });
  const file = path.join(dir, 'split.dxf');

  const plain = await run(['text', file]);
  assert.equal(plain.total, 2);
  assert.deepEqual(plain.items.map((item) => item.text), ['MT', '12']);
  assert.ok(plain.items.every((item) => item.source === undefined));

  const merged = await run(['text', file, '--query', 'mt-12']);
  assert.equal(merged.total, 1);
  assert.equal(merged.items[0].text, 'MT-12');
  assert.equal(merged.items[0].source, 'merged-attrib');
  assert.deepEqual(merged.items[0].mergedTexts, ['MT', '12']);
  assert.equal(merged.items[0].block, '图签A');
  assert.equal(merged.items[0].layer, 'TITLE');

  // 单个属性本身能命中时，不再重复输出合并项
  const single = await run(['text', file, '--query', 'mt']);
  assert.equal(single.total, 1);
  assert.equal(single.items[0].text, 'MT');
  assert.equal(single.items[0].source, undefined);
});

test('merged-attrib 严格按单个 INSERT 实例分组，不跨相邻同名块串并', async (t) => {
  const dxf = buildAttribDxf([
    {
      x: 500,
      y: 0,
      block: '图签A',
      layer: 'TITLE',
      attribs: [
        { y: 10, text: 'MT', tag: '图号' },
        { y: 20, text: '12', tag: '编号' },
      ],
    },
    {
      x: 510,
      y: 0,
      block: '图签A',
      layer: 'TITLE',
      attribs: [
        { y: 30, text: 'OT', tag: '图号' },
        { y: 40, text: '05', tag: '编号' },
      ],
    },
  ]);
  const dir = makeTempDir(t, { 'instances.dxf': dxf });
  const file = path.join(dir, 'instances.dxf');

  const first = await run(['text', file, '--query', 'mt-12']);
  assert.equal(first.total, 1);
  assert.deepEqual(first.items[0].mergedTexts, ['MT', '12']);
  assert.equal(first.items[0].x, 500);
  assert.equal(first.items[0].y, 0);

  const second = await run(['text', file, '--query', 'ot-05']);
  assert.equal(second.total, 1);
  assert.deepEqual(second.items[0].mergedTexts, ['OT', '05']);
  assert.equal(second.items[0].x, 510);

  // 旧逻辑会把相邻同名块串成 MT-12-OT-05
  const cross = await run(['text', file, '--query', '12-ot']);
  assert.equal(cross.total, 0);

  // 显式 ownerHandle / insertHandle 优先于连续 seq 与空间邻近
  const handleModel = {
    texts: [],
    dimensions: [],
    geometry: [],
    inserts: [],
    attribs: [
      { kind: 'attrib', seq: 0, block: '图签A', layer: 'TITLE', text: 'MT', x: 0, y: 0, ownerHandle: 'A1' },
      { kind: 'attrib', seq: 1, block: '图签A', layer: 'TITLE', text: '12', x: 0, y: 0, ownerHandle: 'A1' },
      { kind: 'attrib', seq: 2, block: '图签A', layer: 'TITLE', text: 'OT', x: 0, y: 0, ownerHandle: 'A2' },
      { kind: 'attrib', seq: 3, block: '图签A', layer: 'TITLE', text: '05', x: 0, y: 0, ownerHandle: 'A2' },
    ],
  };
  const handled = buildMergedAttribItems(handleModel);
  assert.deepEqual(handled.map((item) => item.mergedTexts), [['MT', '12'], ['OT', '05']]);
});

test('merged-attrib 支持同实例逆序属性并按字母前缀规范化命中 MT-12', async (t) => {
  const dxf = buildAttribDxf([
    {
      x: 500,
      y: 0,
      block: '图签A',
      layer: 'TITLE',
      attribs: [
        { y: 10, text: '12', tag: '编号' },
        { y: 20, text: 'MT', tag: '图号' },
      ],
    },
  ]);
  const dir = makeTempDir(t, { 'reversed.dxf': dxf });
  const file = path.join(dir, 'reversed.dxf');

  const merged = await run(['text', file, '--query', 'MT-12']);
  assert.equal(merged.total, 1);
  assert.equal(merged.items[0].source, 'merged-attrib');
  assert.equal(merged.items[0].text, '12-MT');
  assert.equal(merged.items[0].text.length, 5);
  assert.deepEqual(merged.items[0].mergedTexts, ['12', 'MT']);

  // 带额外描述属性时，规范化候选 MT-12-木纹仍可被 MT-12 子串命中
  const descModel = {
    texts: [],
    dimensions: [],
    geometry: [],
    inserts: [],
    attribs: [
      { kind: 'attrib', seq: 0, block: '图签B', layer: 'TITLE', text: '木纹', x: 10, y: 10, ownerHandle: 'B1' },
      { kind: 'attrib', seq: 1, block: '图签B', layer: 'TITLE', text: '12', x: 10, y: 20, ownerHandle: 'B1' },
      { kind: 'attrib', seq: 2, block: '图签B', layer: 'TITLE', text: 'MT', x: 10, y: 30, ownerHandle: 'B1' },
    ],
  };
  const descMerged = buildMergedAttribItems(descModel);
  assert.equal(descMerged.length, 1);
  assert.equal(descMerged[0].text, '木纹-12-MT');
  assert.ok(descMerged[0].textAlternates.includes('MT-12-木纹'));
});

test('merged-attrib 对缺失句柄的密集 20 个 ATTRIB 施加条目数与字符上限', () => {
  const longText = (i) => `LONG-ATTR-${String(i).padStart(2, '0')}-XXXXXXXXXXXXXX`;
  const dxf = buildAttribDxf([
    {
      x: 0,
      y: 0,
      block: '密集块',
      layer: 'TITLE',
      attribs: Array.from({ length: 20 }, (_, i) => ({ x: i * 5, y: 0, text: longText(i), tag: '属性' })),
    },
  ]);
  const model = parseDxfBuffer(Buffer.from(dxf, 'utf8'));
  const merged = buildMergedAttribItems(model);
  assert.ok(merged.length >= 2);
  for (const item of merged) {
    assert.ok(item.mergedTexts.length <= 8);
    assert.ok(item.mergedSeqs.length <= 8);
    assert.ok(item.text.length <= 160);
  }
  assert.ok(merged.every((item) => item.mergedSeqs.length < 20));

  // 无 INSERT 归属的密集 20 条独立 ATTRIB：锚点邻域聚类不得传递闭包成长串
  const unattachedModel = {
    texts: [],
    dimensions: [],
    geometry: [],
    inserts: [],
    attribs: Array.from({ length: 20 }, (_, i) => ({
      kind: 'attrib',
      seq: i,
      block: '密集块',
      layer: 'TITLE',
      text: longText(i),
      x: i * 2,
      y: 0,
      height: 2.5,
    })),
  };
  const fallback = buildMergedAttribItems(unattachedModel);
  assert.ok(fallback.length >= 1);
  for (const item of fallback) {
    assert.ok(item.mergedTexts.length <= 8);
    assert.ok(item.mergedSeqs.length <= 8);
    assert.ok(item.text.length <= 160);
  }
  assert.ok(fallback.every((item) => item.mergedSeqs.length < 20));
});

/* -------------------------------------------------------------------------- */
/* 批量检索、图纸空间、面积与标注渲染（v2 渐进增强）                            */
/* -------------------------------------------------------------------------- */

function buildSheetsDxf() {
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
  // 闭合多段线（带 bulge 的边）当作区域外框
  entity('LWPOLYLINE', [
    [8, 'AREA'], [90, '4'], [70, '1'],
    [10, '0'], [20, '0'],
    [10, '2000'], [20, '0'], [42, '0'],
    [10, '2000'], [20, '2000'],
    [10, '0'], [20, '2000'],
  ]);
  // HATCH：1 条边界环（1000x1000 洞口）
  entity('HATCH', [
    [8, 'AREA'], [70, '0'], [71, '0'], [91, '1'], [92, '1'], [93, '4'],
    [72, '1'], [10, '500'], [20, '500'], [11, '1500'], [21, '500'],
    [72, '1'], [10, '1500'], [20, '500'], [11, '1500'], [21, '1500'],
    [72, '1'], [10, '1500'], [20, '1500'], [11, '500'], [21, '1500'],
    [72, '1'], [10, '500'], [20, '1500'], [11, '500'], [21, '500'],
    [97, '0'],
  ]);
  // LEADER：箭头在第一组 10/20（DXF 约定）
  entity('LEADER', [
    [8, 'TEXT'], [71, '1'], [72, '0'], [76, '1'],
    [10, '300'], [20, '300'],
    [10, '600'], [20, '400'],
  ]);
  entity('TEXT', [[8, 'TEXT'], [10, '620'], [20, '410'], [40, '50'], [1, 'MT-04 弧 5.900']]);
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

const SHEETS_DXF = buildSheetsDxf();

test('summary reports model/paper space census without changing legacy counters', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF, 'plan.dxf': SYNTHETIC_DXF });

  const sheets = await run(['summary', path.join(dir, 'sheets.dxf')]);
  assert.equal(sheets.error, undefined);
  assert.deepEqual(sheets.spaces, {
    model: { entityCount: 5 },
    paper: { entityCount: 1, layoutCount: 1, viewportCount: 1 },
  });
  // 顶层既有字段与计数口径保持不变
  assert.equal(sheets.counts.geometry, 2);
  assert.equal(sheets.counts.texts, 2);
  assert.ok(JSON.stringify(sheets).length < 3072);

  // 老图纸（无 67 码 / 无视口）全部归 model，不出现图纸空间实体
  const legacy = await run(['summary', path.join(dir, 'plan.dxf')]);
  assert.equal(legacy.spaces.model.entityCount, 13);
  assert.equal(legacy.spaces.paper.entityCount, 0);
  assert.equal(legacy.spaces.paper.viewportCount, 0);
  assert.deepEqual(legacy.counts, {
    entities: 13,
    texts: 2,
    attribs: 2,
    dimensions: 1,
    geometry: 6,
  });
});

test('text --queries groups hits after a single decode and annotates space + leaderTip', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');

  const batch = await run(['text', file, '--queries', 'MT-04,弧,5.900']);
  assert.equal(batch.error, undefined);
  assert.deepEqual(batch.queries, ['MT-04', '弧', '5.900']);
  assert.equal(batch.total, 1);
  assert.deepEqual(batch.items[0].matchedQueries, ['MT-04', '弧', '5.900']);
  assert.equal(batch.grouped.length, 3);
  assert.ok(batch.grouped.every((group) => group.total === 1 && group.items[0].text === 'MT-04 弧 5.900'));

  // space 标注：模型空间文字 = model，图纸空间文字 = paper
  assert.equal(batch.items[0].space, 'model');
  const paper = await run(['text', file, '--queries', '图纸说明']);
  assert.equal(paper.items[0].space, 'paper');
  assert.equal(paper.items[0].text, '图纸说明');

  // leaderTip 取同空间最近箭头（LEADER 首个顶点 300,300）
  const tip = batch.items[0].leaderTip;
  assert.deepEqual({ x: tip.x, y: tip.y, layer: tip.layer }, { x: 300, y: 300, layer: 'TEXT' });
  assert.ok(tip.distance > 0 && tip.distance < 2000);

  // 多个关键词命中的项只在顶层并集出现一次
  const shared = await run(['text', file, '--queries', 'MT-04,MT']);
  assert.equal(shared.total, 1);
  assert.deepEqual(shared.items[0].matchedQueries, ['MT-04', 'MT']);
  assert.equal(shared.grouped.length, 2);
});

test('query --types accepts a comma list and exposes LWPOLYLINE bulge', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');

  const multi = await run(['query', file, '--types', 'ARC,CIRCLE,SPLINE,HATCH']);
  assert.equal(multi.error, undefined);
  assert.deepEqual(multi.items.map((item) => item.type).sort(), ['CIRCLE', 'HATCH']);
  const hatch = multi.items.find((item) => item.type === 'HATCH');
  assert.equal(hatch.loopCount, 1);
  assert.equal(hatch.layer, 'AREA');

  const polylines = await run(['query', file, '--types', 'lwpolyline,polyline']);
  assert.equal(polylines.total, 1);
  assert.equal(polylines.items[0].type, 'LWPOLYLINE');
  assert.equal(polylines.items[0].closed, true);
  // 全为 0 的 bulge 不输出，避免噪音
  assert.equal(polylines.items[0].bulge, undefined);

  // 单值 --type 仍按原语义工作
  const single = await run(['query', file, '--type', 'CIRCLE']);
  assert.equal(single.total, 1);
});

test('viewports command lists paper/model mapping and projects --map-point', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');

  const listed = await run(['viewports', file]);
  assert.equal(listed.error, undefined);
  assert.equal(listed.total, 2);
  assert.equal(listed.mappedViewportCount, 1);
  const overall = listed.viewports.find((viewport) => viewport.number === 1);
  assert.equal(overall.isOverallPaperViewport, true);
  const detail = listed.viewports.find((viewport) => viewport.number === 2);
  assert.deepEqual(detail.paperCenter, { x: 100, y: 50 });
  assert.equal(detail.paperWidth, 200);
  assert.equal(detail.viewHeight, 1500);
  assert.equal(detail.scale, 0.1);

  const projected = await run(['viewports', file, '--map-point', '100,50']);
  assert.equal(projected.mapPoint.matched, true);
  assert.deepEqual(projected.mapPoint.modelPoint, { x: 5000, y: 2500 });
  assert.equal(projected.mapPoint.viewport.number, 2);

  // 视口之外的纸空间点不应被映射
  const outside = await run(['viewports', file, '--map-point', '900,900']);
  assert.equal(outside.mapPoint.matched, false);
  assert.equal(outside.mapPoint.modelPoint, null);

  const bad = await run(['viewports', file, '--map-point', 'abc']);
  assert.equal(bad.error, 'USAGE');
});

test('area command nets HATCH holes against the outer polyline in square metres', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');

  const mm = await run(['area', file, '--unit', 'mm']);
  assert.equal(mm.error, undefined);
  assert.equal(mm.unit, 'mm');
  assert.equal(mm.scaleToSqm, 1e-6);
  assert.equal(mm.loopCount, 2);
  assert.equal(mm.grossAreaRaw, 4000000);
  assert.equal(mm.holeAreaRaw, 1000000);
  assert.equal(mm.netAreaRaw, 3000000);
  assert.equal(mm.netAreaSqm, 3);
  assert.deepEqual(mm.regions.map((region) => region.role), ['outer', 'hole']);

  const m = await run(['area', file, '--unit', 'm']);
  assert.equal(m.netAreaSqm, 3000000);
  const cm = await run(['area', file, '--unit', 'cm']);
  assert.ok(Math.abs(cm.netAreaSqm - 300) < 1e-6);

  // --types 只统计 HATCH 时只剩洞口环；--layer 可过滤到无环图层
  const hatchOnly = await run(['area', file, '--types', 'HATCH', '--unit', 'mm']);
  assert.equal(hatchOnly.loopCount, 1);
  assert.equal(hatchOnly.netAreaRaw, 1000000);
  const wallOnly = await run(['area', file, '--layer', 'WALL', '--unit', 'mm']);
  assert.equal(wallOnly.netAreaRaw, 0);
  assert.ok(wallOnly.warnings.includes('no-loops-after-filter'));
});

test('render --markers flips Y, and --format png degrades to SVG without a rasterizer', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');
  const svgPath = path.join(dir, 'marked.svg');

  const marked = await run(['render', file, '--out', svgPath, '--markers', '620,410:MT-04;300,300']);
  assert.equal(marked.error, undefined);
  assert.equal(marked.markerCount, 2);
  const svg = fs.readFileSync(svgPath, 'utf8');
  assert.ok(svg.includes('class="sa-markers"'));
  // 与矢量渲染一致的 Y 轴翻转：CAD y=410 → SVG cy=-410
  assert.ok(svg.includes('cy="-410"'));
  assert.equal(/cy="410"/.test(svg), false);
  assert.ok(svg.includes('MT-04'));

  // 无栅格器：保留 .svg 并回报降级信息
  const pngOut = path.join(dir, 'sheet.png');
  const degraded = await run(['render', file, '--out', pngOut, '--format', 'png'], {
    run: () => ({ ok: true, status: 0 }),
    fileExists: (candidate) => fs.existsSync(candidate),
    platform: 'linux',
    env: {},
    rsvgConvert: 'rsvg-convert',
    pythonCandidates: ['python3'],
    chromeCandidates: [],
  });
  assert.equal(degraded.error, undefined);
  assert.equal(degraded.format, 'svg');
  assert.equal(degraded.requestedFormat, 'png');
  assert.equal(degraded.outPath, path.join(dir, 'sheet.svg'));
  assert.equal(degraded.svgFallbackPath, path.join(dir, 'sheet.svg'));
  assert.match(degraded.pngFallbackReason, /no-svg-rasterizer-available/);
  assert.ok(typeof degraded.installHint === 'string' && degraded.installHint.length > 0);
  assert.equal(fs.existsSync(degraded.outPath), true);
  assert.equal(fs.existsSync(pngOut), false);

  // --format 取值非法直接报 USAGE
  const badFormat = await run(['render', file, '--out', path.join(dir, 'x.svg'), '--format', 'jpeg']);
  assert.equal(badFormat.error, 'USAGE');
});

test('loadCadDatabase returns a single-decode database split by drawing space', async (t) => {
  const dir = makeTempDir(t, { 'sheets.dxf': SHEETS_DXF });
  const file = path.join(dir, 'sheets.dxf');

  const db = await loadCadDatabase(file);
  assert.equal(db.error, undefined);
  assert.equal(db.format, 'dxf');
  assert.equal(db.filePath, path.resolve(file));
  assert.equal(db.acadVersion, 'AC1027');
  assert.equal(db.acadVersionName, 'AutoCAD 2013');

  for (const key of [
    'format', 'filePath', 'acadVersion', 'acadVersionName', 'layers', 'blocks',
    'modelEntities', 'paperEntities', 'viewports', 'hatches', 'leaders', 'attribs',
    'spaces', 'raw',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(db, key), `missing key: ${key}`);
  }

  assert.equal(db.modelEntities.length, 5);
  assert.equal(db.paperEntities.length, 1);
  assert.equal(db.paperEntities[0].text, '图纸说明');
  assert.ok(db.modelEntities.every((item) => item.space === 'model' || item.space === undefined));
  assert.equal(db.viewports.length, 2);
  assert.equal(db.hatches.length, 1);
  assert.equal(db.leaders.length, 1);
  assert.equal(db.attribs.length, 0);
  assert.deepEqual(db.spaces, {
    model: { entityCount: 5 },
    paper: { entityCount: 1, layoutCount: 1, viewportCount: 1 },
  });
  // raw 保留完整统一模型，便于调用方自行取几何/文本
  assert.equal(db.raw.counts.geometry, 2);
  assert.ok(Array.isArray(db.raw.texts));

  // 错误路径不伪装成数据库
  const missing = await loadCadDatabase(path.join(dir, 'nope.dxf'));
  assert.equal(missing.error, 'FILE_NOT_FOUND');
});
