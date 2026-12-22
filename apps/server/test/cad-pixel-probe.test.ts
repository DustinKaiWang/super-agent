import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  colorHistogram,
  cropImage,
  extractSegments,
  nearestAci,
  probeImage,
  readPng,
  renderPixmap,
  writePng,
} from '../bundled-skills/file-inspector/scripts/cad-pixel-probe.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(TEST_DIR, '..');
const SKILL_DIR = path.join(SERVER_DIR, 'bundled-skills', 'file-inspector');
const SCRIPT_PATH = path.join(SKILL_DIR, 'scripts', 'cad-pixel-probe.mjs');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');
const REFERENCE_PATH = path.join(SKILL_DIR, 'references', 'cad-screenshot-to-dxf.md');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-pixel-probe-'));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const WIDTH = 320;
const HEIGHT = 210;
const BLACK = [0, 0, 0];
const GREEN = [0, 255, 0];
const RED = [255, 0, 0];

function setPixel(rgb: Uint8Array, x: number, y: number, color: number[]): void {
  const offset = (y * WIDTH + x) * 3;
  rgb[offset] = color[0];
  rgb[offset + 1] = color[1];
  rgb[offset + 2] = color[2];
}

function pixelAt(png: { width: number; rgb: Uint8Array }, x: number, y: number): number[] {
  const offset = (y * png.width + x) * 3;
  return [png.rgb[offset], png.rgb[offset + 1], png.rgb[offset + 2]];
}


const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function testCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(testCrc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function buildTestPng(
  width: number,
  height: number,
  colorType: number,
  filteredRows: Buffer[],
  beforeIdat: Buffer[] = [],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    ...beforeIdat,
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(filteredRows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function filterTestRows(rows: Buffer[], bpp: number, filterType: number): Buffer[] {
  const out: Buffer[] = [];
  let previous = Buffer.alloc(rows[0].length);
  for (const row of rows) {
    const encoded = Buffer.alloc(row.length + 1);
    encoded[0] = filterType;
    for (let i = 0; i < row.length; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = previous[i];
      const upperLeft = i >= bpp ? previous[i - bpp] : 0;
      let predictor = 0;
      if (filterType === 1) predictor = left;
      else if (filterType === 2) predictor = up;
      else if (filterType === 3) predictor = Math.floor((left + up) / 2);
      else if (filterType === 4) {
        const estimate = left + up - upperLeft;
        const pLeft = Math.abs(estimate - left);
        const pUp = Math.abs(estimate - up);
        const pUpperLeft = Math.abs(estimate - upperLeft);
        predictor = pLeft <= pUp && pLeft <= pUpperLeft ? left : pUp <= pUpperLeft ? up : upperLeft;
      }
      encoded[i + 1] = (row[i] - predictor) & 0xff;
    }
    out.push(encoded);
    previous = row;
  }
  return out;
}

function createSyntheticCadPng(): { filePath: string; rgb: Uint8Array } {
  const rgb = new Uint8Array(WIDTH * HEIGHT * 3);
  for (let x = 40; x <= 239; x++) {
    setPixel(rgb, x, 30, GREEN);
    setPixel(rgb, x, 149, GREEN);
    setPixel(rgb, x, 180, RED);
  }
  for (let y = 30; y <= 149; y++) {
    setPixel(rgb, 40, y, GREEN);
    setPixel(rgb, 239, y, GREEN);
  }
  const filePath = path.join(tmpDir, 'synthetic-cad.png');
  writePng(filePath, WIDTH, HEIGHT, rgb);
  return { filePath, rgb };
}

const synthetic = createSyntheticCadPng();
const syntheticPng = readPng(synthetic.filePath);

test('readPng / writePng round-trip preserves RGB pixels without loss', () => {
  const width = 7;
  const height = 5;
  const source = new Uint8Array(width * height * 3);
  for (let i = 0; i < source.length; i++) source[i] = (i * 37 + 11) % 256;
  const filePath = path.join(tmpDir, 'roundtrip.png');
  writePng(filePath, width, height, source);
  const decoded = readPng(filePath);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Buffer.from(decoded.rgb), Buffer.from(source));

  assert.equal(syntheticPng.width, WIDTH);
  assert.equal(syntheticPng.height, HEIGHT);
  assert.deepEqual(pixelAt(syntheticPng, 0, 0), BLACK);
  assert.deepEqual(pixelAt(syntheticPng, 40, 30), GREEN);
  assert.deepEqual(pixelAt(syntheticPng, 100, 180), RED);
});

test('readPng decodes all five PNG filters and required color types', () => {
  const rgbRows = [
    Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 15, 25, 35]),
    Buffer.from([25, 35, 45, 80, 90, 100, 110, 120, 130, 5, 15, 25]),
  ];
  const expectedRgb = Buffer.concat(rgbRows);
  for (let filterType = 0; filterType <= 4; filterType++) {
    const filePath = path.join(tmpDir, `filter-${filterType}.png`);
    fs.writeFileSync(filePath, buildTestPng(4, 2, 2, filterTestRows(rgbRows, 3, filterType)));
    assert.deepEqual(Buffer.from(readPng(filePath).rgb), expectedRgb);
  }

  const grayPath = path.join(tmpDir, 'gray.png');
  fs.writeFileSync(grayPath, buildTestPng(2, 2, 0, filterTestRows([Buffer.from([10, 20]), Buffer.from([30, 40])], 1, 0)));
  assert.deepEqual(Array.from(readPng(grayPath).rgb), [10, 10, 10, 20, 20, 20, 30, 30, 30, 40, 40, 40]);

  const indexedPath = path.join(tmpDir, 'indexed.png');
  const palette = pngChunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0]));
  const transparency = pngChunk('tRNS', Buffer.from([255, 128]));
  fs.writeFileSync(
    indexedPath,
    buildTestPng(2, 2, 3, filterTestRows([Buffer.from([0, 1]), Buffer.from([1, 0])], 1, 0), [palette, transparency]),
  );
  const indexed = readPng(indexedPath);
  assert.deepEqual(Array.from(indexed.rgb), [255, 0, 0, 0, 255, 0, 0, 255, 0, 255, 0, 0]);
  assert.deepEqual(Array.from(indexed.alpha ?? []), [255, 128, 128, 255]);

  const grayAlphaPath = path.join(tmpDir, 'gray-alpha.png');
  fs.writeFileSync(
    grayAlphaPath,
    buildTestPng(2, 1, 4, filterTestRows([Buffer.from([10, 255, 20, 128])], 2, 4)),
  );
  const grayAlpha = readPng(grayAlphaPath);
  assert.deepEqual(Array.from(grayAlpha.rgb), [10, 10, 10, 20, 20, 20]);
  assert.deepEqual(Array.from(grayAlpha.alpha ?? []), [255, 128]);

  const rgbaPath = path.join(tmpDir, 'rgba.png');
  fs.writeFileSync(
    rgbaPath,
    buildTestPng(2, 1, 6, filterTestRows([Buffer.from([1, 2, 3, 255, 4, 5, 6, 128])], 4, 3)),
  );
  const rgba = readPng(rgbaPath);
  assert.deepEqual(Array.from(rgba.rgb), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(Array.from(rgba.alpha ?? []), [255, 128]);
});

test('colors identifies background, green and red with nearest ACI hints', () => {
  const result = colorHistogram(syntheticPng, { top: 5 });
  assert.equal(result.totalPixels, WIDTH * HEIGHT);
  assert.equal(result.distinctColors, 3);
  assert.deepEqual(
    result.colors.map((entry: { hex: string }) => entry.hex),
    ['#000000', '#00FF00', '#FF0000'],
  );

  const byHex = new Map(result.colors.map((entry: { hex: string }) => [entry.hex, entry]));
  assert.equal(byHex.get('#000000').count, WIDTH * HEIGHT - 636 - 200);
  assert.equal(byHex.get('#000000').aci, 0);
  assert.equal(byHex.get('#00FF00').count, 636);
  assert.equal(byHex.get('#00FF00').aci, 3);
  assert.equal(byHex.get('#FF0000').count, 200);
  assert.equal(byHex.get('#FF0000').aci, 1);

  assert.equal(nearestAci(255, 255, 255).index, 7);
  assert.equal(nearestAci(128, 128, 128).index, 8);
  assert.equal(nearestAci(192, 192, 192).index, 9);
  assert.equal(nearestAci(0, 255, 255).index, 4);
  assert.equal(nearestAci(0, 0, 255).index, 5);
  assert.equal(nearestAci(255, 0, 255).index, 6);
});

test('segments extracts exact horizontal and vertical green rectangle edges', () => {
  const result = extractSegments(syntheticPng, {
    rgb: [0, 255, 0],
    tol: 0,
    minLen: 20,
    mergeGap: 0,
  });

  assert.equal(result.horizontal.length, 2);
  assert.deepEqual(
    result.horizontal.map((segment: { y: number; x0: number; x1: number; length: number }) => ({
      y: segment.y,
      x0: segment.x0,
      x1: segment.x1,
      length: segment.length,
    })),
    [
      { y: 30, x0: 40, x1: 239, length: 200 },
      { y: 149, x0: 40, x1: 239, length: 200 },
    ],
  );

  assert.equal(result.vertical.length, 2);
  assert.deepEqual(
    result.vertical.map((segment: { x: number; y0: number; y1: number; length: number }) => ({
      x: segment.x,
      y0: segment.y0,
      y1: segment.y1,
      length: segment.length,
    })),
    [
      { x: 40, y0: 30, y1: 149, length: 120 },
      { x: 239, y0: 30, y1: 149, length: 120 },
    ],
  );

  const redLine = extractSegments(syntheticPng, { rgb: [255, 0, 0], minLen: 20 });
  assert.equal(redLine.horizontal.length, 1);
  assert.equal(redLine.horizontal[0].y, 180);
  assert.equal(redLine.horizontal[0].x0, 40);
  assert.equal(redLine.horizontal[0].x1, 239);
});

test('probe returns exact non-background color transition intervals', () => {
  const result = probeImage(syntheticPng, [
    { kind: 'col', x: 100, y0: 25, y1: 35 },
    { kind: 'row', y: 180, x0: 35, x1: 45 },
  ]);

  assert.deepEqual(result.background, BLACK);
  assert.equal(result.probes.length, 2);
  assert.deepEqual(
    result.probes[0].runs.map((run: { from: number; to: number; hex: string }) => ({
      from: run.from,
      to: run.to,
      hex: run.hex,
    })),
    [{ from: 30, to: 30, hex: '#00FF00' }],
  );
  assert.deepEqual(
    result.probes[1].runs.map((run: { from: number; to: number; hex: string }) => ({
      from: run.from,
      to: run.to,
      hex: run.hex,
    })),
    [{ from: 40, to: 45, hex: '#FF0000' }],
  );
});

test('pixmap renders coordinate rulers, legend and character map while rejecting oversized bbox', () => {
  const result = renderPixmap(syntheticPng, { bbox: [38, 28, 46, 34], bg: [0, 0, 0] });
  assert.equal(result.width, 8);
  assert.equal(result.height, 6);
  assert.ok(result.rulerX[0].includes('38'));
  assert.ok(result.rulerX[1].includes('+'));
  assert.ok(result.legend.some((entry: { hex: string; char: string }) => entry.hex === '#00FF00' && entry.char === 'A'));
  assert.equal(result.rows[0], ' 28 ........');
  assert.equal(result.rows[2], ' 30 ..AAAAAA');
  assert.equal(result.map.split('\n')[2], '..AAAAAA');

  assert.throws(
    () => renderPixmap(syntheticPng, { bbox: [0, 0, 200, 120] }),
    /160x120/,
  );
});

test('crop scales nearest-neighbor and can convert black background to white', () => {
  const outPath = path.join(tmpDir, 'crop.png');
  const result = cropImage(syntheticPng, {
    bbox: [38, 28, 46, 34],
    out: outPath,
    scale: 4,
  });
  assert.equal(result.width, 32);
  assert.equal(result.height, 24);
  const cropped = readPng(outPath);
  assert.equal(cropped.width, (46 - 38) * 4);
  assert.equal(cropped.height, (34 - 28) * 4);
  assert.deepEqual(pixelAt(cropped, 0, 0), BLACK);
  assert.deepEqual(pixelAt(cropped, 8, 8), GREEN);

  const whitePath = path.join(tmpDir, 'crop-white.png');
  cropImage(syntheticPng, {
    bbox: [38, 28, 46, 34],
    out: whitePath,
    scale: 2,
    whiteBg: true,
  });
  const white = readPng(whitePath);
  assert.equal(white.width, 16);
  assert.equal(white.height, 12);
  assert.deepEqual(pixelAt(white, 0, 0), [255, 255, 255]);
  assert.deepEqual(pixelAt(white, 4, 4), GREEN);
});

test('CLI subcommands return valid JSON with exit code 0 and structured errors on failure', () => {
  const colorsRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'colors', synthetic.filePath, '--top', '3'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(colorsRun.status, 0, colorsRun.stderr);
  const colorsJson = JSON.parse(colorsRun.stdout);
  assert.equal(colorsJson.colors.length, 3);
  assert.equal(colorsJson.colors[0].hex, '#000000');
  assert.equal(colorsJson.colors[1].aci, 3);

  const segmentsRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'segments', synthetic.filePath, '--rgb', '0,255,0', '--min-len', '20', '--merge-gap', '0'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(segmentsRun.status, 0, segmentsRun.stderr);
  const segmentsJson = JSON.parse(segmentsRun.stdout);
  assert.equal(segmentsJson.horizontal.length, 2);
  assert.equal(segmentsJson.vertical.length, 2);

  const cropOut = path.join(tmpDir, 'cli-crop.png');
  const cropRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'crop', synthetic.filePath, '--bbox', '38,28,46,34', '--out', cropOut, '--scale', '4'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(cropRun.status, 0, cropRun.stderr);
  const cropJson = JSON.parse(cropRun.stdout);
  assert.equal(cropJson.width, 32);
  assert.equal(cropJson.height, 24);
  assert.equal(readPng(cropOut).width, 32);

  const badRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'pixmap', synthetic.filePath, '--bbox', '0,0,200,120'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(badRun.status, 0);
  assert.match(JSON.parse(badRun.stderr).error, /160x120/);
});

test('SKILL.md and CAD reference cover capability-first routing and SOP redlines', () => {
  const skill = fs.readFileSync(SKILL_PATH, 'utf8');
  assert.match(skill, /能力优先/);
  const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(frontmatter, 'SKILL.md frontmatter missing');
  const descriptionLine = frontmatter[1].split(/\r?\n/).find((line: string) => line.startsWith('description:'));
  assert.ok(descriptionLine, 'frontmatter description missing');
  for (const token of [
    'CAD 截图转 1:1 DXF 复刻',
    'Python/`uv` 能力优先',
    '征求用户同意代装',
    '拒绝或离线受限再降级内置 Node',
    '纯文本轻切片与 `.dwg` 二进制直读直通内置 Node',
  ]) {
    assert.ok(descriptionLine.includes(token), `frontmatter description missing token: ${token}`);
  }
  assert.match(skill, /probePythonRuntime\(\)/);
  assert.match(skill, /未经用户确认/);
  assert.match(skill, /uv run --with/);
  assert.match(skill, /libredwg-wasm/);
  assert.match(skill, /cad-pixel-probe\.mjs/);
  assert.match(skill, /references\/cad-screenshot-to-dxf\.md/);

  const section35Start = skill.indexOf('### 3.5');
  const section4Start = skill.indexOf('## 4.');
  assert.ok(section35Start > 0 && section4Start > section35Start);
  const section35 = skill.slice(section35Start, section4Start).replace(/\r\n/g, '\n').trimEnd();
  assert.ok(section35.split('\n').length <= 15, `section 3.5 exceeds 15 lines: ${section35.split('\n').length}`);

  const reference = fs.readFileSync(REFERENCE_PATH, 'utf8');
  for (const token of [
    '视觉只负责确认语义',
    '1:1',
    'dimlfac',
    '1.0',
    'EZDXF',
    'dimtxsty',
    'MatplotlibBackend.finalize()',
    'set_size_inches',
    'set_position([0, 0, 1, 1])',
    'set_aspect("auto")',
    'verify_overlay.py',
    '--src',
    '--dxf',
    '--out',
    '--px-mm',
    '--x0',
    '--y0',
    '--tol',
    'units.MM',
    'doc.set_modelspace_vport',
    'doc.audit().errors',
    'uv run --with ezdxf,numpy,pillow,matplotlib',
    'miss',
    'extra',
    '黄色 = 漏画',
    '红色 = 多画',
  ]) {
    assert.ok(reference.includes(token), `reference missing token: ${token}`);
  }
});