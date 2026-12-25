import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { renderCad, probePythonRuntime } from './render-cad.mjs';
import { exportDwgRenderScene, tryConvertDwgToDxfWithOda } from './inspect-dwg.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RENDER_MJS = path.join(SCRIPT_DIR, 'render-cad.mjs');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-cad-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function writeRichDxfWithEzdxf(runtime, dxfPath) {
  const pyCode = `
import ezdxf
doc = ezdxf.new("R2013")
doc.header["$INSUNITS"] = 4
for name, color in [("WALL", 1), ("ARCH", 5), ("ANNO", 3), ("HATCH", 4)]:
    if name not in doc.layers:
        doc.layers.add(name, color=color)

inner = doc.blocks.new(name="INNER_BLK")
inner.add_circle((0, 0), radius=35, dxfattribs={"layer": "ARCH"})
inner.add_line((-50, 0), (50, 0), dxfattribs={"layer": "ARCH"})

outer = doc.blocks.new(name="OUTER_BLK")
outer.add_blockref("INNER_BLK", insert=(100, 50), dxfattribs={"layer": "ARCH", "xscale": 1.2, "yscale": 1.2, "rotation": 30})
outer.add_line((0, 0), (120, 0), dxfattribs={"layer": "WALL"})

msp = doc.modelspace()
msp.add_blockref("OUTER_BLK", insert=(100, 100), dxfattribs={"layer": "WALL", "xscale": 1.0, "yscale": 1.0, "rotation": 0})

# Closed LWPOLYLINE with bulge arc segment
msp.add_lwpolyline(
    [(300, 100, 0, 0, 0.41421356), (700, 100, 0, 0, 0), (700, 450, 0, 0, 0), (300, 450, 0, 0, 0)],
    format="xyseb",
    close=True,
    dxfattribs={"layer": "WALL"},
)

# HATCH fill
hatch = msp.add_hatch(color=4, dxfattribs={"layer": "HATCH"})
hatch.paths.add_polyline_path([(320, 150), (680, 150), (680, 420), (320, 420)], is_closed=True)

# Chinese & code texts
msp.add_text("CH-MT-04-弧面", height=24, dxfattribs={"layer": "ANNO", "insert": (400, 260)})
mt = msp.add_mtext("轴线A 施工范围", dxfattribs={"layer": "ANNO", "char_height": 20})
mt.set_location((120, 520))

doc.saveas(${JSON.stringify(dxfPath)})
`;
  await execFileAsync(runtime.command, [...runtime.prefixArgs, '-c', pyCode], {
    timeout: 60000,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });
}

function buildSyntheticSceneJson() {
  return {
    format: 'dwg',
    engine: 'libredwg-wasm',
    acadVersion: 'AC1032',
    header: { acadVersion: 'AC1032', insunits: 4, units: 'millimeters' },
    layers: [
      { name: '0', color: 7 },
      { name: 'WALL', color: 1 },
      { name: 'ARCH', color: 5 },
      { name: 'ANNO', color: 3 },
    ],
    blockDefinitions: {
      INNER_SEG: {
        basePoint: [0, 0],
        geometry: [
          { type: 'LINE', layer: 'ARCH', x1: 0, y1: 0, x2: 120, y2: 0 },
          { type: 'CIRCLE', layer: 'ARCH', cx: 60, cy: 30, radius: 22 },
        ],
        texts: [],
        attribs: [],
        dimensions: [],
        hatches: [],
        inserts: [],
      },
      OUTER_FRAME: {
        basePoint: [0, 0],
        geometry: [
          {
            type: 'LWPOLYLINE',
            layer: 'WALL',
            closed: true,
            vertices: [
              { x: 0, y: 0, bulge: 0.4142 },
              { x: 200, y: 0, bulge: 0 },
              { x: 200, y: 150, bulge: 0 },
              { x: 0, y: 150, bulge: 0 },
            ],
          },
        ],
        texts: [],
        attribs: [],
        dimensions: [],
        hatches: [],
        inserts: [
          { name: 'INNER_SEG', layer: 'ARCH', point: [20, 20], scaleX: -1, scaleY: 1, rotation: 0 },
        ],
      },
    },
    geometry: [],
    hatches: [
      {
        layer: 'WALL',
        color: 4,
        loops: [[[100, 100], [500, 100], [500, 350], [100, 350]]],
      },
    ],
    texts: [
      { kind: 'text', layer: 'ANNO', text: 'CH-MT-04-弧面', x: 220, y: 210, height: 18, rotation: 0 },
    ],
    attribs: [],
    dimensions: [],
    inserts: [
      { name: 'OUTER_FRAME', layer: 'WALL', position: { x: 180, y: 140 }, scaleX: 1.5, scaleY: 1.2, rotation: 15 },
    ],
  };
}

function assertPngValidAndNonBlank(pngPath, minWidth = 200, minHeight = 150) {
  const buf = fs.readFileSync(pngPath);
  assert.ok(buf.length > 2048, `PNG too small: ${buf.length} bytes`);
  assert.deepEqual(
    [...buf.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'PNG signature mismatch',
  );
  // IHDR width/height at offsets 16..24 (big-endian uint32)
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.ok(width >= minWidth, `PNG width ${width} < ${minWidth}`);
  assert.ok(height >= minHeight, `PNG height ${height} < ${minHeight}`);
}

async function assertPngNotSolidColor(pngPath) {
  // Use python/uv if available to verify pixel variance > 0
  const runtime = await probePythonRuntime();
  if (!runtime.ok) return;
  const code = `
from PIL import Image, ImageStat
im = Image.open(${JSON.stringify(pngPath)}).convert("RGB")
stat = ImageStat.Stat(im)
avg_std = sum(stat.stddev) / 3.0
print(f"{avg_std:.4f}")
`;
  const { stdout } = await execFileAsync(runtime.command, [...runtime.prefixArgs, '-c', code], {
    timeout: 60000,
    windowsHide: true,
  });
  const std = Number(String(stdout).trim());
  assert.ok(Number.isFinite(std) && std > 1.0, `Expected non-solid image pixels, got stddev=${std}`);
}

test('probePythonRuntime returns structured error when neither uv nor python is available', async () => {
  const res = await probePythonRuntime({
    execFile: async () => {
      throw new Error('not found');
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'PYTHON_RENDER_UNAVAILABLE');
  assert.ok(Array.isArray(res.howToFix) && res.howToFix.length > 0);
});

test('exportDwgRenderScene preserves blockDefinitions and INSERT transforms', async (t) => {
  const dir = makeTempDir(t);
  const fakeDwg = path.join(dir, 'sample.dwg');
  fs.writeFileSync(fakeDwg, Buffer.from('AC1027\0\0\0\0\0\0', 'latin1'));

  const scene = await exportDwgRenderScene(fakeDwg, {
    loadLibredwg: async () => ({
      parseDwgBuffer: async () => ({
        header: { acadVersion: 'AC1027', insunits: 4 },
        layers: [{ name: 'WALL', color: 1 }],
        blocks: [
          {
            name: 'BLK_A',
            basePoint: { x: 10, y: 20 },
            entities: [
              { type: 'LINE', layer: '0', startPoint: { x: 10, y: 20 }, endPoint: { x: 50, y: 20 } },
              { type: 'TEXT', layer: '0', text: '块内文字', insertionPoint: { x: 15, y: 25 }, height: 5 },
            ],
          },
        ],
        entities: [
          {
            type: 'INSERT',
            name: 'BLK_A',
            layer: 'WALL',
            insertionPoint: { x: 100, y: 200 },
            scaleX: -2,
            scaleY: 3,
            rotation: 45,
          },
        ],
      }),
    }),
  });

  assert.equal(scene.error, undefined);
  assert.ok(scene.blockDefinitions.BLK_A);
  assert.deepEqual(scene.blockDefinitions.BLK_A.basePoint, [10, 20]);
  assert.equal(scene.blockDefinitions.BLK_A.geometry.length, 1);
  assert.equal(scene.blockDefinitions.BLK_A.texts.length, 1);
  assert.equal(scene.inserts[0].scaleX, -2);
  assert.equal(scene.inserts[0].scaleY, 3);
  assert.equal(scene.inserts[0].rotation, 45);
  assert.deepEqual(scene.inserts[0].point, [100, 200]);
  assert.deepEqual(scene.inserts[0].position, { x: 100, y: 200 });

  // tryConvertDwgToDxfWithOda gracefully reports unavailable when ODA is absent
  const odaRes = await tryConvertDwgToDxfWithOda(fakeDwg, dir, { odaConverter: null });
  assert.equal(odaRes.ok, false);
  assert.equal(odaRes.reason, 'ODA_UNAVAILABLE');
});

test('render-cad.mjs renders DXF full view, bbox zoom, highlight overlay, and DWG scene JSON', async (t) => {
  const runtime = await probePythonRuntime();
  if (!runtime.ok) {
    t.skip('Python render runtime (uv/ezdxf/matplotlib/Pillow) unavailable in this environment');
    return;
  }

  const dir = makeTempDir(t);
  const dxfPath = path.join(dir, 'sample.dxf');
  await writeRichDxfWithEzdxf(runtime, dxfPath);

  const fullPng = path.join(dir, 'full.png');
  const bboxPng = path.join(dir, 'bbox.png');
  const highlightPng = path.join(dir, 'highlight.png');
  const scenePath = path.join(dir, 'scene.json');
  const scenePng = path.join(dir, 'scene.png');
  const regionsPath = path.join(dir, 'regions.json');

  fs.writeFileSync(scenePath, JSON.stringify(buildSyntheticSceneJson()), 'utf8');
  fs.writeFileSync(
    regionsPath,
    JSON.stringify([
      {
        label: 'CH-MT-04-弧面核验',
        areaText: '1.25 m²',
        color: '#ff5722',
        points: [
          { x: 300, y: 100, bulge: 0.41421356 },
          { x: 700, y: 100, bulge: 0 },
          { x: 700, y: 450, bulge: 0 },
          { x: 300, y: 450, bulge: 0 },
        ],
        holes: [[[450, 220], [550, 220], [550, 320], [450, 320]]],
      },
    ]),
    'utf8',
  );

  // 1) Full DXF view via CLI (real Node subprocess)
  const { stdout: cliOut } = await execFileAsync(
    process.execPath,
    [RENDER_MJS, dxfPath, '--out', fullPng, '--queries', 'CH-MT-04,轴线', '--dpi', '120', '--width', '1000', '--height', '700'],
    { timeout: 180000, windowsHide: true },
  );
  const fullRes = JSON.parse(String(cliOut).trim());
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.inputKind, 'dxf');
  assert.equal(fullRes.matchedQueries.length, 2);
  const hitCh = fullRes.matchedQueries.find((m) => m.query === 'CH-MT-04');
  assert.ok(hitCh);
  assert.ok(Math.abs(hitCh.x - 400) < 1e-2);
  assert.ok(Math.abs(hitCh.y - 260) < 1e-2);
  assertPngValidAndNonBlank(fullPng, 800, 500);
  await assertPngNotSolidColor(fullPng);

  // 2) BBox zoom view via API
  const bboxRes = await renderCad(dxfPath, {
    out: bboxPng,
    bbox: '250,0,750,500',
    dpi: 120,
    width: 900,
    height: 600,
  });
  assert.equal(bboxRes.ok, true);
  assert.deepEqual(bboxRes.worldBbox, { minX: 250, minY: 0, maxX: 750, maxY: 500 });
  assertPngValidAndNonBlank(bboxPng, 700, 400);

  // 3) Highlight verification PNG
  const hlRes = await renderCad(dxfPath, {
    out: highlightPng,
    highlight: regionsPath,
    queries: 'CH-MT-04',
    markers: '500,270:中心点',
    dpi: 120,
    width: 1000,
    height: 700,
  });
  assert.equal(hlRes.ok, true);
  assert.equal(hlRes.highlightCount, 1);
  assertPngValidAndNonBlank(highlightPng, 800, 500);
  await assertPngNotSolidColor(highlightPng);

  // 4) Simulated DWG scene JSON (with nested INSERT + negative mirror scale + bulge)
  const sceneRes = await renderCad(scenePath, {
    out: scenePng,
    queries: 'CH-MT-04',
    dpi: 120,
    width: 1000,
    height: 700,
  });
  assert.equal(sceneRes.ok, true);
  assert.equal(sceneRes.inputKind, 'scene-json');
  assert.ok(sceneRes.matchedQueries.some((m) => m.query === 'CH-MT-04'));
  assertPngValidAndNonBlank(scenePng, 800, 500);
  await assertPngNotSolidColor(scenePng);
});
