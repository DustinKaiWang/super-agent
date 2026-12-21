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
  probePythonRuntime,
  parseDxfBuffer,
  cleanCadText,
  parseAcadVersionMagic,
  inspectDwgHeader,
  parseDocxBuffer,
  parseXlsxBuffer,
  parsePptxBuffer,
  readZipIndex,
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
