import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  parseDxfBuffer,
  cleanCadText,
  computeBbox,
  finalizeModel,
} from './_dxf-parser.mjs';
import {
  classifyEntitySpace,
  extractPlainText,
  extractLeaderArrowTip,
  findNearestLeaderTip,
  extractViewports,
  mapPaperPointToModel,
  computePolylineLoopArea,
  extractHatchLoops,
  computeNetArea,
  parseMarkersArg,
  injectSvgMarkers,
  tryRasterizeSvgToPng,
} from './_cad-geometry.mjs';

const execFileAsync = promisify(execFile);
const LIBREDWG_NATIVE = Symbol('libredwg-native');

const KNOWN_FLAGS = new Set([
  'help',
  'pretty',
  'layer',
  'block',
  'query',
  'queries',
  'offset',
  'limit',
  'bbox',
  'type',
  'types',
  'out',
  'width',
  'height',
  'dry-run',
  'markers',
  'format',
  'map-point',
  'unit',
]);

const BOOLEAN_FLAGS = new Set(['help', 'pretty', 'dry-run']);

const DWG_HOW_TO_FIX = [
  'Install the optional WASM decoder: pnpm add @mlightcad/libredwg-web',
  'Install ODA File Converter and set ODA_FILE_CONVERTER=/path/to/ODAFileConverter (or add ODAFileConverter to PATH)',
  'Or open the drawing in CAD software and save/export it as ASCII DXF (.dxf), then inspect the .dxf file',
];

export const HELP_TEXT = `file-inspector — progressive DWG/DXF inspector

Usage:
  node inspect-dwg.mjs summary <file>
  node inspect-dwg.mjs text <file> [--layer <name>] [--block <name>] [--query <keyword>] [--queries "A,B,C"] [--offset 0] [--limit 100]
  node inspect-dwg.mjs query <file> [--layer <name>] [--bbox x1,y1,x2,y2] [--block <name>] [--type <type>] [--types "ARC,CIRCLE,HATCH"] [--limit 100]
  node inspect-dwg.mjs viewports <file> [--map-point x,y]
  node inspect-dwg.mjs area <file> [--layer <name>] [--bbox x1,y1,x2,y2] [--types "LWPOLYLINE,HATCH"] [--unit mm|cm|m]
  node inspect-dwg.mjs render <file> --out <path.svg> [--layer <name>] [--bbox x1,y1,x2,y2] [--width 1200] [--height 800]
  node inspect-dwg.mjs render <file> --dry-run [--layer <name>] [--bbox x1,y1,x2,y2]
  node inspect-dwg.mjs --help

Commands:
  summary   Compact JSON overview (header, bbox, top layers/blocks, counts, model/paper spaces)
  text      Cleaned TEXT/MTEXT, block ATTRIBs and DIMENSION texts with pagination
            --queries decodes once and returns per-keyword grouped hits (+ space / matchedQueries / leaderTip)
  query     Filter entities by layer, bbox, block name or entity type (--types accepts a comma list)
  viewports List paper/model viewports; --map-point projects a paper-space point into model space
  area      Net area (m2) of closed polylines and HATCH loops: --unit mm|cm|m, --layer, --bbox, --types
  render    Write a lightweight read-only vector SVG (auto viewBox + Y flip)
            --dry-run renders in memory only and returns { dryRun, bytes, viewBox, elementCount }
            --markers "x,y:label;x2,y2" overlays cross-hairs; --format png rasterises (falls back to .svg)

DWG loading:
  Layer 0: 6-byte acadVersion magic precheck (AC10xx) before any decoder runs
  Layer 1: optional @mlightcad/libredwg-web WASM decoder
  Layer 2: ODAFileConverter via ODA_FILE_CONVERTER, PATH or common install locations
`;

const ACI_COLORS = {
  1: '#c62828',
  2: '#b8860b',
  3: '#2e7d32',
  4: '#00838f',
  5: '#1565c0',
  6: '#ad1457',
  7: '#1f2328',
  8: '#616161',
  9: '#9e9e9e',
};

/**
 * DWG/DXF 明文 6 字节 acadVersion 魔数 → 可读 AutoCAD 版本。
 * DWG 文件头前 6 字节是明文 ASCII（如 AC1027），可在任何解码器介入前做零成本预检。
 */
export const ACAD_VERSION_MAGIC = {
  AC1004: 'AutoCAD R9',
  AC1006: 'AutoCAD R10',
  AC1009: 'AutoCAD R11/R12',
  AC1012: 'AutoCAD R13',
  AC1014: 'AutoCAD R14',
  AC1015: 'AutoCAD 2000',
  AC1018: 'AutoCAD 2004',
  AC1021: 'AutoCAD 2007',
  AC1024: 'AutoCAD 2010',
  AC1027: 'AutoCAD 2013',
  AC1031: 'AutoCAD 2018 (pre-release)',
  AC1032: 'AutoCAD 2018',
};

const ACAD_MAGIC_PATTERN = /^AC10\d\d$/;

/** 可读版本名：仅对已知魔数返回，未知 AC10xx 返回 null 而不猜测。 */
export function describeAcadVersion(magic) {
  if (!magic) return null;
  const key = String(magic).trim().toUpperCase();
  return ACAD_VERSION_MAGIC[key] ?? null;
}

/**
 * 读取缓冲区前 6 字节 acadVersion 魔数。
 * @param {Buffer | Uint8Array} buffer
 * @returns {{ magic: string, acadVersion: string, acadVersionName: string | null } | null}
 */
export function parseAcadVersionMagic(buffer) {
  if (!buffer || buffer.length < 6) return null;
  const magic = Buffer.from(buffer).toString('latin1', 0, 6);
  if (!ACAD_MAGIC_PATTERN.test(magic)) return null;
  return { magic, acadVersion: magic, acadVersionName: describeAcadVersion(magic) };
}

/**
 * DWG 头部预检：区分「合法 AC10xx 魔数」「伪装的文本 DXF」「彻底损坏/伪装二进制」。
 * @param {Buffer | Uint8Array} buffer
 */
export function inspectDwgHeader(buffer) {
  const parsed = parseAcadVersionMagic(buffer);
  if (parsed) return { ok: true, ...parsed };
  const buf = buffer ? Buffer.from(buffer) : Buffer.alloc(0);
  const rawHead = buf.toString('latin1', 0, Math.min(buf.length, 6));
  const printable = [...rawHead].map((ch) => (/[\x20-\x7e]/.test(ch) ? ch : '.')).join('');
  return {
    ok: false,
    bytes: buf.length,
    rawMagic: rawHead.replace(/[^\x20-\x7e]/g, '.') || null,
    printableMagic: printable || null,
    looksLikeDxfText: looksLikeDxfText(buf.toString('utf8', 0, Math.min(buf.length, 8192))),
  };
}

function buildInvalidDwgHeaderError(header) {
  const detail = header.bytes < 6
    ? `file is only ${header.bytes} byte(s) long`
    : `first 6 bytes are "${header.printableMagic}" instead of an AC10xx magic`;
  const dxfHint = header.looksLikeDxfText
    ? ' The content looks like an ASCII DXF drawing: rename it to .dxf and re-run against the .dxf file.'
    : '';
  return {
    error: 'DWG_INVALID_HEADER',
    format: 'dwg',
    message: `Refusing to decode this .dwg file: ${detail}. Expected a DWG header magic such as AC1012/AC1014/AC1015/AC1018/AC1021/AC1024/AC1027/AC1032. Decoders (WASM/ODA) were not invoked, so a corrupt or mislabeled file cannot crash them.${dxfHint}`,
    rawMagic: header.rawMagic,
    bytes: header.bytes,
    looksLikeDxfText: header.looksLikeDxfText,
    expectedMagic: Object.keys(ACAD_VERSION_MAGIC),
    howToFix: [
      'Verify the file is a real DWG (open it in CAD software; a 0-byte or truncated download is a common cause)',
      'If the drawing is actually ASCII DXF, rename it to .dxf — DXF bypasses the DWG decoders entirely',
      'Re-export the drawing as DWG 2013+ (AC1027/AC1032) from CAD software and retry',
    ],
  };
}

function usageError(message) {
  const error = new Error(message);
  error.cliCode = 'USAGE';
  return error;
}

function parseArgv(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    let key = arg.slice(2);
    let value;
    const equals = key.indexOf('=');
    if (equals >= 0) {
      value = key.slice(equals + 1);
      key = key.slice(0, equals);
    }
    if (!KNOWN_FLAGS.has(key)) throw usageError(`Unknown option: --${key}`);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = value === undefined ? true : value !== 'false';
      continue;
    }
    if (value === undefined) {
      i += 1;
      if (i >= argv.length) throw usageError(`Missing value for --${key}`);
      value = String(argv[i]);
    }
    flags[key] = value;
  }

  return { command: positionals[0], file: positionals[1], flags };
}

function parseIntegerFlag(value, fallback, minimum, flagName) {
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw usageError(`--${flagName} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function parseBboxValue(value) {
  const parts = String(value).split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
    throw usageError('--bbox must be four comma-separated numbers: x1,y1,x2,y2');
  }
  const [x1, y1, x2, y2] = parts;
  return {
    minX: Math.min(x1, x2),
    minY: Math.min(y1, y2),
    maxX: Math.max(x1, x2),
    maxY: Math.max(y1, y2),
  };
}

function roundNum(value, digits = 4) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundBbox(bbox, digits = 4) {
  if (!bbox) return null;
  return {
    minX: roundNum(bbox.minX, digits),
    minY: roundNum(bbox.minY, digits),
    maxX: roundNum(bbox.maxX, digits),
    maxY: roundNum(bbox.maxY, digits),
  };
}

function bboxesOverlap(a, b) {
  if (!a || !b) return false;
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  const rounded = roundNum(value, 4);
  if (Number.isInteger(rounded)) return String(rounded);
  return String(rounded).replace(/0+$/, '').replace(/\.$/, '');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hslToHex(hue, saturation, lightness) {
  const s = saturation / 100;
  const l = lightness / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (channel) => Math.round((channel + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function aciToHex(aci) {
  const index = Math.abs(Math.trunc(aci));
  if (ACI_COLORS[index]) return ACI_COLORS[index];
  if (index >= 10 && index <= 249) {
    return hslToHex(((index - 10) * 1.5) % 360, 55, 42);
  }
  if (index >= 250 && index <= 255) {
    const grey = 0x33 + (index - 250) * 0x1f;
    const hex = grey.toString(16).padStart(2, '0');
    return `#${hex}${hex}${hex}`;
  }
  return '#1f2328';
}

function trueColorToHex(trueColor) {
  return `#${(Math.trunc(trueColor) & 0xffffff).toString(16).padStart(6, '0')}`;
}

function resolveItemColor(item, layerMap) {
  if (Number.isFinite(item.trueColor)) return trueColorToHex(item.trueColor);
  if (Number.isFinite(item.color)) {
    const aci = Math.trunc(item.color);
    if (aci > 0 && aci < 256) return aciToHex(aci);
  }
  const layer = layerMap.get(item.layer);
  if (layer) {
    if (Number.isFinite(layer.trueColor)) return trueColorToHex(layer.trueColor);
    if (Number.isFinite(layer.color)) return aciToHex(layer.color);
  }
  return '#1f2328';
}

async function readInputFile(filePath) {
  try {
    return await fsp.readFile(filePath);
  } catch (error) {
    const wrapped = new Error(`Cannot read file "${filePath}": ${error.message}`);
    wrapped.cliCode = error.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'FILE_READ_FAILED';
    throw wrapped;
  }
}

function getDeps(deps) {
  return deps && typeof deps === 'object' ? deps : {};
}

async function fileExists(filePath) {
  try {
    return (await fsp.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function commonOdaLocations(platform, env) {
  if (platform === 'win32') {
    const join = path.win32.join;
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA, 'C:\\Program Files'].filter(Boolean);
    const locations = [];
    for (const root of roots) {
      locations.push(join(root, 'ODA', 'ODAFileConverter', 'ODAFileConverter.exe'));
      locations.push(join(root, 'ODA', 'ODAFileConverter.exe'));
    }
    return [...new Set(locations)];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/ODAFileConverter.app/Contents/MacOS/ODAFileConverter',
      '/usr/local/bin/ODAFileConverter',
      '/opt/homebrew/bin/ODAFileConverter',
    ];
  }
  return [
    '/usr/bin/ODAFileConverter',
    '/usr/local/bin/ODAFileConverter',
    '/opt/ODAFileConverter/ODAFileConverter',
    '/opt/ODA/ODAFileConverter',
    '/opt/oda/ODAFileConverter',
  ];
}

function commonOdaRoots(platform, env) {
  if (platform === 'win32') {
    const join = path.win32.join;
    return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter(Boolean)
      .map((root) => join(root, 'ODA'));
  }
  if (platform === 'darwin') return ['/Applications'];
  return ['/opt'];
}

async function findOdaInRoot(root, exeNames) {
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/oda/i.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      for (const name of exeNames) {
        const direct = path.join(dir, name);
        if (await fileExists(direct)) return direct;
      }
      try {
        const nested = await fsp.readdir(dir, { withFileTypes: true });
        for (const sub of nested) {
          if (!sub.isDirectory()) continue;
          for (const name of exeNames) {
            const candidate = path.join(dir, sub.name, name);
            if (await fileExists(candidate)) return candidate;
          }
        }
      } catch {
        // Permission denied or missing nested folder: keep probing.
      }
    }
  } catch {
    // Root does not exist or is unreadable.
  }
  return null;
}

async function resolveOdaConverter(deps) {
  if (Object.prototype.hasOwnProperty.call(deps, 'odaConverter')) {
    return deps.odaConverter || null;
  }
  if (typeof deps.findOdaConverter === 'function') {
    return (await deps.findOdaConverter()) || null;
  }

  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const exeNames = platform === 'win32' ? ['ODAFileConverter.exe', 'ODAFileConverter'] : ['ODAFileConverter'];

  const envPath = env.ODA_FILE_CONVERTER;
  if (envPath) {
    if (await fileExists(envPath)) return envPath;
    try {
      const stat = await fsp.stat(envPath);
      if (stat.isDirectory()) {
        for (const name of exeNames) {
          const candidate = path.join(envPath, name);
          if (await fileExists(candidate)) return candidate;
        }
      }
    } catch {
      // Invalid ODA_FILE_CONVERTER; continue with PATH probing.
    }
  }

  const pathValue = env.PATH ?? env.Path ?? '';
  const separator = platform === 'win32' ? ';' : ':';
  for (const dir of String(pathValue).split(separator)) {
    if (!dir) continue;
    for (const name of exeNames) {
      const candidate = path.join(dir, name);
      if (await fileExists(candidate)) return candidate;
    }
  }

  for (const candidate of commonOdaLocations(platform, env)) {
    if (await fileExists(candidate)) return candidate;
  }
  for (const root of commonOdaRoots(platform, env)) {
    const found = await findOdaInRoot(root, exeNames);
    if (found) return found;
  }
  return null;
}

async function findConvertedDxf(outDir, originalName) {
  try {
    const entries = await fsp.readdir(outDir, { withFileTypes: true });
    const dxfFiles = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.dxf'))
      .map((entry) => entry.name);
    if (dxfFiles.length === 0) return null;
    const expected = `${path.basename(originalName, path.extname(originalName)).toLowerCase()}.dxf`;
    const exact = dxfFiles.find((name) => name.toLowerCase() === expected);
    return path.join(outDir, exact || dxfFiles[0]);
  } catch {
    return null;
  }
}

async function convertWithOda(inputPath, buffer, converter, deps) {
  const tmpRoot = deps.tmpdir || os.tmpdir();
  const workDir = await fsp.mkdtemp(path.join(tmpRoot, 'doc-cad-oda-'));
  try {
    const inDir = path.join(workDir, 'in');
    const outDir = path.join(workDir, 'out');
    await fsp.mkdir(inDir, { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });
    const fileName = path.basename(inputPath);
    const tempInput = path.join(inDir, fileName);
    await fsp.writeFile(tempInput, buffer);

    let convertedPath = null;
    if (typeof converter === 'function') {
      const returned = await converter({
        inputPath: tempInput,
        inDir,
        outDir,
        fileName,
        targetVersion: 'ACAD2018',
        outputFormat: 'DXF',
        recurse: '0',
        audit: '1',
      });
      if (typeof returned === 'string' && returned) convertedPath = returned;
    } else {
      const runExecFile = deps.execFile || execFileAsync;
      await runExecFile(
        converter,
        [inDir, outDir, 'ACAD2018', 'DXF', '0', '1', fileName],
        {
          timeout: deps.convertTimeoutMs || 120000,
          windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
    }

    if (!convertedPath || !(await fileExists(convertedPath))) {
      convertedPath = await findConvertedDxf(outDir, fileName);
    }
    if (!convertedPath) throw new Error(`ODAFileConverter produced no DXF output in ${outDir}`);

    const dxfBuffer = await fsp.readFile(convertedPath);
    const model = parseDxfBuffer(dxfBuffer);
    model.format = 'dwg';
    model.engine = 'oda-dxf';
    return finalizeModel(model);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extractName(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const nested = value.name ?? value.value ?? value.string;
    if (typeof nested === 'string') return nested.trim();
  }
  return '';
}

function extractHandle(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    return extractHandle(value.handle ?? value.handleHex ?? value.handle_hex ?? value.value ?? value.code);
  }
  return String(value).trim();
}

function extractPoint(value) {
  if (!value) return null;
  if (Array.isArray(value)) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const z = Number(value[2]);
    return { x, y, z: Number.isFinite(z) ? z : 0 };
  }
  if (typeof value === 'object') {
    if (value.point && typeof value.point === 'object' && value.x === undefined && value.y === undefined) {
      return extractPoint(value.point);
    }
    const x = Number(value.x ?? value[0]);
    const y = Number(value.y ?? value[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const z = Number(value.z ?? value[2]);
    return { x, y, z: Number.isFinite(z) ? z : 0 };
  }
  return null;
}

function extractText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    const nested = value.text_value ?? value.textValue ?? value.text ?? value.value ?? value.string;
    if (nested !== undefined && nested !== null && nested !== value) return extractText(nested);
  }
  return '';
}

function normalizeLibredwgType(raw) {
  if (raw === undefined || raw === null) return '';
  const value = typeof raw === 'object' ? (raw.name ?? raw.type ?? raw.className ?? '') : raw;
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/^(DWG_TYPE_|ENTITY_|ACDB|ACAD_)/, '')
    .replace(/[^A-Z0-9_]/g, '');
}

function firstPoint(...candidates) {
  for (const candidate of candidates) {
    const point = extractPoint(candidate);
    if (point) return point;
  }
  return null;
}

function mapLibredwgRotation(value, native, fallback = 0) {
  const num = toNumber(value);
  if (num === undefined) return fallback;
  return native ? (num * 180) / Math.PI : num;
}

function extractTableEntries(source) {
  if (Array.isArray(source)) return source;
  if (!source || typeof source !== 'object') return [];
  if (Array.isArray(source.entries)) return source.entries;
  if (Array.isArray(source.items)) return source.items;
  return Object.entries(source).map(([name, value]) => (
    value && typeof value === 'object' ? { name, ...value } : { name }
  ));
}

/**
 * libredwg nests ATTRIB text under several shapes (string, `{ text: ... }`,
 * arrays of chunks). `extractText` copes with the common wrappers; anything
 * deeper is flattened with `extractPlainText` from `_cad-geometry.mjs`.
 */
function attribTextOf(entity) {
  const raw = entity.text_value ?? entity.textValue ?? entity.text ?? entity.value;
  const nested = extractText(raw);
  if (nested) return nested;
  return extractPlainText(raw);
}

function mapLibredwgEntity(entity, options = {}) {
  if (!entity || typeof entity !== 'object') return null;
  const native = Boolean(options.native);
  const type = normalizeLibredwgType(
    entity.type ?? entity.entityType ?? entity.entity_type ?? entity.objectType ?? entity.className,
  );
  const layer = extractName(entity.layer ?? entity.layerName ?? entity.layer_name) || '0';
  const rawColor = toNumber(entity.colorIndex ?? entity.color_index ?? entity.aci ?? entity.color);
  const base = { type, layer, space: classifyEntitySpace(entity) };
  if (rawColor !== undefined) base.color = rawColor;

  if (type === 'TEXT') {
    const point = firstPoint(
      entity.startPoint,
      entity.insertionPoint,
      entity.ins_pt,
      entity.insert_pt,
      entity.position,
      entity,
    ) || { x: 0, y: 0 };
    return {
      kind: 'text',
      type: 'TEXT',
      ...base,
      text: cleanCadText(extractText(entity.text ?? entity.text_value ?? entity.textValue ?? entity.value ?? entity.string)),
      x: point.x,
      y: point.y,
      height: toNumber(entity.textHeight ?? entity.height ?? entity.text_height) ?? 0,
      rotation: mapLibredwgRotation(entity.rotation ?? entity.rot ?? entity.angle, native),
    };
  }

  if (type === 'MTEXT') {
    const point = firstPoint(entity.insertionPoint, entity.ins_pt, entity.position, entity) || { x: 0, y: 0 };
    return {
      kind: 'mtext',
      type: 'MTEXT',
      ...base,
      text: cleanCadText(extractText(entity.text ?? entity.text_value ?? entity.textValue ?? entity.value ?? entity.content)),
      x: point.x,
      y: point.y,
      height: toNumber(entity.textHeight ?? entity.height ?? entity.text_height) ?? 0,
      rotation: mapLibredwgRotation(entity.rotation ?? entity.rot ?? entity.angle, native),
      width: toNumber(entity.rectWidth ?? entity.width ?? entity.reference_width),
    };
  }

  if (type === 'ATTRIB') {
    const textSource = entity.text && typeof entity.text === 'object' ? entity.text : null;
    const point = firstPoint(
      textSource?.startPoint,
      textSource?.start_point,
      entity.insertionPoint,
      entity.ins_pt,
      entity.position,
      entity,
    ) || { x: 0, y: 0 };
    const rotationValue = textSource?.rotation ?? entity.rotation ?? entity.rot;
    const attrib = {
      kind: 'attrib',
      type: 'ATTRIB',
      ...base,
      text: cleanCadText(attribTextOf(entity)),
      tag: extractName(entity.tag ?? entity.attrTag ?? entity.tag_value ?? entity.tagValue),
      x: point.x,
      y: point.y,
      height: toNumber(textSource?.textHeight ?? textSource?.height ?? entity.textHeight ?? entity.height ?? entity.text_height) ?? 0,
      rotation: mapLibredwgRotation(rotationValue, native),
      block: extractName(entity.block ?? entity.blockName ?? entity.block_name) || null,
    };
    const attribHandle = extractHandle(entity.handle ?? entity.handleHex ?? entity.handle_hex);
    if (attribHandle) attrib.handle = attribHandle;
    const ownerHandle = extractHandle(
      entity.ownerHandle ?? entity.owner_handle ?? entity.ownerhandle ?? entity.owner,
    );
    if (ownerHandle) attrib.ownerHandle = ownerHandle;
    const insertHandle = extractHandle(entity.insertHandle ?? entity.insert_handle ?? entity.insert);
    if (insertHandle) attrib.insertHandle = insertHandle;
    return attrib;
  }

  if (type === 'INSERT') {
    const point = firstPoint(entity.insertionPoint, entity.ins_pt, entity.position, entity) || { x: 0, y: 0 };
    const blockName = extractName(
      entity.blockHeader ?? entity.block_header ?? entity.block ?? entity.blockName ?? entity.block_name ?? entity.name,
    );
    const scaleX = toNumber(
      entity.xScale ?? entity.scaleX ?? entity.scale_x ?? entity.xscale ?? entity.sx ?? entity.scaleFactors?.x ?? entity.scale_factors?.x,
    ) ?? 1;
    const scaleY = toNumber(
      entity.yScale ?? entity.scaleY ?? entity.scale_y ?? entity.yscale ?? entity.sy ?? entity.scaleFactors?.y ?? entity.scale_factors?.y,
    ) ?? 1;
    const insert = {
      kind: 'insert',
      type: 'INSERT',
      ...base,
      name: blockName,
      x: point.x,
      y: point.y,
      point: [point.x, point.y],
      position: { x: point.x, y: point.y },
      scaleX,
      scaleY,
      rotation: mapLibredwgRotation(entity.rotation ?? entity.rot, native),
    };
    const insertHandle = extractHandle(entity.handle ?? entity.handleHex ?? entity.handle_hex);
    if (insertHandle) insert.handle = insertHandle;
    const insertOwnerHandle = extractHandle(
      entity.ownerHandle ?? entity.owner_handle ?? entity.ownerhandle,
    );
    if (insertOwnerHandle) insert.ownerHandle = insertOwnerHandle;
    const rawAttribs = Array.isArray(entity.attribs)
      ? entity.attribs
      : Array.isArray(entity.attributes)
        ? entity.attributes
        : Array.isArray(entity.ATTRIBS)
          ? entity.ATTRIBS
          : [];
    const attribs = rawAttribs
      .map((rawAttrib) => mapLibredwgEntity({ ...rawAttrib, type: 'ATTRIB', block: blockName }, options))
      .filter(Boolean);
    if (insertHandle) {
      for (const attrib of attribs) {
        if (!attrib.insertHandle) attrib.insertHandle = insertHandle;
      }
    }
    return [insert, ...attribs];
  }

  if (type === 'DIMENSION') {
    const point = firstPoint(
      entity.textPoint,
      entity.text_mid_pt,
      entity.textMidPoint,
      entity.definitionPoint,
      entity.def_pt,
      entity.position,
      entity,
    ) || { x: 0, y: 0 };
    const rawText = cleanCadText(extractText(entity.text ?? entity.text_value ?? entity.textValue ?? entity.override_text ?? entity.dim_text));
    const measurement = toNumber(entity.measurement ?? entity.actual_measurement ?? entity.dim_value);
    const text = rawText && rawText !== '<>' ? rawText : measurement !== undefined ? String(Math.round(measurement * 10000) / 10000) : '';
    return {
      kind: 'dimension',
      type: 'DIMENSION',
      ...base,
      text,
      measurement,
      x: point.x,
      y: point.y,
      rotation: mapLibredwgRotation(entity.rotationAngle ?? entity.rotation ?? entity.rot, native),
      block: extractName(entity.block ?? entity.name ?? entity.blockName ?? entity.block_name) || null,
    };
  }

  if (type === 'LINE') {
    const p1 = firstPoint(
      entity.startPoint,
      entity.start,
      entity.p1,
      entity.from,
      { x: entity.start_x ?? entity.x1, y: entity.start_y ?? entity.y1 },
    );
    const p2 = firstPoint(
      entity.endPoint,
      entity.end,
      entity.p2,
      entity.to,
      { x: entity.end_x ?? entity.x2, y: entity.end_y ?? entity.y2 },
    );
    if (!p1 || !p2) return null;
    return {
      type: 'LINE',
      ...base,
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      points: [[p1.x, p1.y], [p2.x, p2.y]],
    };
  }

  if (type === 'LWPOLYLINE' || type === 'POLYLINE' || type === 'POLYLINE2D' || type === 'POLYLINE3D') {
    const rawPoints = entity.points ?? entity.vertices ?? entity.pts ?? entity.vertexList ?? [];
    const vertices = [];
    if (Array.isArray(rawPoints)) {
      for (const rawPoint of rawPoints) {
        const point = extractPoint(rawPoint?.point ?? rawPoint?.position ?? rawPoint);
        if (!point) continue;
        const bulge = toNumber(rawPoint?.bulge ?? rawPoint?.bulge_value ?? rawPoint?.bulgeValue ?? rawPoint?.b);
        vertices.push({ x: point.x, y: point.y, bulge: bulge ?? 0 });
      }
    }
    const points = vertices.map((vertex) => [vertex.x, vertex.y]);
    const flags = toNumber(entity.flags ?? entity.flag) ?? 0;
    const closedBit = Boolean(flags & 1) || (native && type === 'LWPOLYLINE' && Boolean(flags & 0x200));
    const closed = entity.closed !== undefined ? Boolean(entity.closed) : closedBit;
    return {
      ...base,
      type: type === 'LWPOLYLINE' ? 'LWPOLYLINE' : 'POLYLINE',
      points,
      vertices,
      closed,
      ...(points[0] ? { x: points[0][0], y: points[0][1] } : {}),
    };
  }

  if (type === 'CIRCLE' || type === 'ARC') {
    const center = firstPoint(entity.center, entity.centerPoint, entity.center_point, {
      x: entity.cx ?? entity.x,
      y: entity.cy ?? entity.y,
    }) || { x: 0, y: 0 };
    const radius = toNumber(entity.radius ?? entity.r) ?? 0;
    if (type === 'CIRCLE') {
      return {
        type: 'CIRCLE',
        ...base,
        x: center.x,
        y: center.y,
        cx: center.x,
        cy: center.y,
        radius,
      };
    }
    return {
      type: 'ARC',
      ...base,
      x: center.x,
      y: center.y,
      cx: center.x,
      cy: center.y,
      radius,
      startAngle: mapLibredwgRotation(entity.startAngle ?? entity.start_angle ?? entity.angle1, native),
      endAngle: mapLibredwgRotation(entity.endAngle ?? entity.end_angle ?? entity.angle2, native),
    };
  }

  return null;
}

function mapLibredwgHeader(db) {
  const source = db.header || db.HEADER || {};
  const header = {
    acadVersion: source.acadVersion ?? source.acad_version ?? source.ACADVER ?? source.version ?? db.acadVersion ?? db.ACADVER ?? null,
    insunits: toNumber(source.insunits ?? source.insUnits ?? source.INSUNITS ?? source.units_code ?? db.insunits ?? db.INSUNITS),
    codepage: source.codepage ?? source.DWGCODEPAGE ?? source.code_page ?? source.codePage ?? null,
    extmin: extractPoint(source.extmin ?? source.EXTMIN),
    extmax: extractPoint(source.extmax ?? source.EXTMAX),
  };
  if (typeof source.units === 'string') header.units = source.units;
  return header;
}

function mapLibredwgLayers(source) {
  return extractTableEntries(source)
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const colorIndex = toNumber(entry.colorIndex ?? entry.color_index ?? entry.aci ?? entry.color);
      const flags = toNumber(entry.flags ?? entry.flag ?? entry.standardFlag ?? entry.standard_flag) ?? 0;
      const off = entry.off !== undefined
        ? Boolean(entry.off)
        : entry.on !== undefined
          ? !entry.on
          : entry.visible === false || (colorIndex !== undefined && colorIndex < 0);
      return {
        name: extractName(entry.name ?? entry.label) || '0',
        color: colorIndex !== undefined ? (Math.abs(Math.trunc(colorIndex)) || 7) : 7,
        off,
        frozen: entry.frozen !== undefined ? Boolean(entry.frozen) : Boolean(flags & 1) || Boolean(flags & 2),
        locked: entry.locked !== undefined ? Boolean(entry.locked) : Boolean(flags & 4),
      };
    });
}

function mapLibredwgBlocks(source) {
  return extractTableEntries(source)
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const entities = Array.isArray(entry.entities)
        ? entry.entities
        : Array.isArray(entry.entitiesList)
          ? entry.entitiesList
          : [];
      return {
        name: extractName(entry.name ?? entry.blockName ?? entry.block_name) || 'unnamed',
        entityCount: toNumber(entry.entityCount ?? entry.entity_count) ?? entities.length,
      };
    });
}

function collectDatabaseEntities(db) {
  if (!db || typeof db !== 'object') return [];
  const candidates = [
    db.entities,
    db.ENTITIES,
    db.modelSpace,
    db.model_space,
    db.MODEL_SPACE,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.entities)) {
      return candidate.entities;
    }
  }
  if (db.entities && typeof db.entities === 'object') return Object.values(db.entities);
  if (db.OBJECTS && typeof db.OBJECTS === 'object') {
    const values = Array.isArray(db.OBJECTS) ? db.OBJECTS : Object.values(db.OBJECTS);
    return values.filter((value) => value && typeof value === 'object' && value.type);
  }
  return [];
}

function collectNestedAttribHandles(entities) {
  const handles = new Set();
  for (const rawEntity of entities) {
    if (!rawEntity || typeof rawEntity !== 'object') continue;
    const type = normalizeLibredwgType(
      rawEntity.type ?? rawEntity.entityType ?? rawEntity.entity_type ?? rawEntity.objectType ?? rawEntity.className,
    );
    if (type !== 'INSERT') continue;
    const rawAttribs = Array.isArray(rawEntity.attribs)
      ? rawEntity.attribs
      : Array.isArray(rawEntity.attributes)
        ? rawEntity.attributes
        : Array.isArray(rawEntity.ATTRIBS)
          ? rawEntity.ATTRIBS
          : [];
    for (const rawAttrib of rawAttribs) {
      if (rawAttrib && rawAttrib.handle !== undefined && rawAttrib.handle !== null) {
        handles.add(String(rawAttrib.handle));
      }
    }
  }
  return handles;
}

function pushMappedItem(model, item) {
  if (item.kind === 'text' || item.kind === 'mtext') model.texts.push(item);
  else if (item.kind === 'attrib') model.attribs.push(item);
  else if (item.kind === 'dimension') model.dimensions.push(item);
  else if (item.kind === 'insert') model.inserts.push(item);
  else model.geometry.push(item);
}

function mapLibredwgBlockDefinitions(source, options = {}) {
  const definitions = {};
  const rawEntityType = (raw) => normalizeLibredwgType(
    raw && typeof raw === 'object'
      ? (raw.type ?? raw.entityType ?? raw.entity_type ?? raw.objectType ?? raw.className)
      : '',
  );
  for (const entry of extractTableEntries(source)) {
    if (!entry || typeof entry !== 'object') continue;
    const blockName = extractName(entry.name ?? entry.blockName ?? entry.block_name);
    if (!blockName) continue;
    const rawEntities = Array.isArray(entry.entities)
      ? entry.entities
      : Array.isArray(entry.entitiesList)
        ? entry.entitiesList
        : [];
    if (rawEntities.length === 0) continue;

    const basePt = firstPoint(
      entry.basePoint,
      entry.base_point,
      entry.origin,
      entry.position,
    ) || { x: 0, y: 0 };

    const nestedAttribHandles = collectNestedAttribHandles(rawEntities);
    const def = {
      basePoint: [basePt.x, basePt.y],
      geometry: [],
      texts: [],
      attribs: [],
      dimensions: [],
      hatches: [],
      inserts: [],
    };
    let seq = 0;
    for (const rawEntity of rawEntities) {
      if (!rawEntity || typeof rawEntity !== 'object') continue;
      const rawType = rawEntityType(rawEntity);
      if (rawType === 'HATCH') {
        def.hatches.push(rawEntity);
        continue;
      }
      if (nestedAttribHandles.size > 0 && rawType === 'ATTRIB') {
        const rawHandle = rawEntity.handle !== undefined && rawEntity.handle !== null ? String(rawEntity.handle) : null;
        if (rawHandle && nestedAttribHandles.has(rawHandle)) continue;
      }
      const mapped = mapLibredwgEntity(rawEntity, options);
      if (!mapped) continue;
      const items = Array.isArray(mapped) ? mapped : [mapped];
      for (const item of items) {
        if (!item) continue;
        item.seq = seq;
        seq += 1;
        pushMappedItem(def, item);
      }
    }

    const total = def.geometry.length + def.texts.length + def.attribs.length
      + def.dimensions.length + def.hatches.length + def.inserts.length;
    if (total > 0) {
      definitions[blockName] = def;
    }
  }
  return definitions;
}

function mapLibredwgDatabase(db, options = {}) {
  if (!db || typeof db !== 'object') throw new Error('libredwg returned an invalid database object');
  const tables = db.tables ?? db.TABLES ?? {};
  const layerSource = db.layers ?? db.LAYERS ?? db.layerTable ?? db.layer_table ?? tables.LAYER ?? tables.layers ?? [];
  const blockSource = db.blocks ?? db.BLOCKS ?? db.blockTable ?? db.block_table ?? tables.BLOCK_RECORD ?? tables.blocks ?? [];
  const model = {
    format: 'dwg',
    engine: 'libredwg-wasm',
    header: mapLibredwgHeader(db),
    layers: mapLibredwgLayers(layerSource),
    blocks: mapLibredwgBlocks(blockSource),
    blockDefinitions: mapLibredwgBlockDefinitions(blockSource, options),
    texts: [],
    attribs: [],
    dimensions: [],
    geometry: [],
    inserts: [],
    otherCount: 0,
  };

  const entities = collectDatabaseEntities(db);
  const nestedAttribHandles = collectNestedAttribHandles(entities);
  // Paper-space side tables decoded by libredwg: kept on the model so that the
  // viewports / area / text(leaderTip) commands share one decoding pass.
  const rawEntityType = (raw) => normalizeLibredwgType(
    raw && typeof raw === 'object'
      ? (raw.type ?? raw.entityType ?? raw.entity_type ?? raw.objectType ?? raw.className)
      : '',
  );
  model.viewports = extractViewports(entities.filter((raw) => rawEntityType(raw).startsWith('VIEWPORT') || rawEntityType(raw) === 'VPORT'));
  model.hatches = entities.filter((raw) => rawEntityType(raw) === 'HATCH');
  model.leaders = entities.filter((raw) => rawEntityType(raw) === 'LEADER' || rawEntityType(raw) === 'MLEADER');
  let seq = 0;
  for (const rawEntity of entities) {
    if (nestedAttribHandles.size > 0 && rawEntity && typeof rawEntity === 'object') {
      const rawType = normalizeLibredwgType(
        rawEntity.type ?? rawEntity.entityType ?? rawEntity.entity_type ?? rawEntity.objectType ?? rawEntity.className,
      );
      const rawHandle = rawEntity.handle !== undefined && rawEntity.handle !== null ? String(rawEntity.handle) : null;
      if (rawType === 'ATTRIB' && rawHandle && nestedAttribHandles.has(rawHandle)) continue;
    }
    const mapped = mapLibredwgEntity(rawEntity, options);
    if (!mapped) {
      model.otherCount += 1;
      continue;
    }
    const items = Array.isArray(mapped) ? mapped : [mapped];
    for (const item of items) {
      if (!item) continue;
      item.seq = seq;
      seq += 1;
      pushMappedItem(model, item);
    }
  }
  return model;
}

function looksLikeDxfText(value) {
  return typeof value === 'string' && /\bSECTION\b/i.test(value) && /\bENTITIES\b/i.test(value);
}

function markLibredwgNative(value) {
  return { [LIBREDWG_NATIVE]: true, value };
}

function normalizeLibredwgOutput(raw) {
  if (raw === null || raw === undefined) throw new Error('libredwg decoder returned an empty result');

  let native = false;
  if (typeof raw === 'object' && raw[LIBREDWG_NATIVE]) {
    native = true;
    raw = raw.value;
    if (raw === null || raw === undefined) throw new Error('libredwg decoder returned an empty result');
  }

  if (typeof raw === 'string') {
    if (!looksLikeDxfText(raw)) throw new Error('libredwg decoder returned a non-DXF string');
    return parseDxfBuffer(Buffer.from(raw, 'utf8'));
  }

  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const buffer = Buffer.from(raw);
    const head = buffer.toString('utf8', 0, Math.min(buffer.length, 4096));
    if (looksLikeDxfText(head)) return parseDxfBuffer(buffer);
    try {
      return mapLibredwgDatabase(JSON.parse(buffer.toString('utf8')), { native });
    } catch {
      throw new Error('libredwg decoder returned binary data that is neither DXF nor a database object');
    }
  }

  if (typeof raw !== 'object') throw new Error('libredwg decoder returned an unsupported value');
  if (looksLikeDxfText(raw.dxf)) return parseDxfBuffer(Buffer.from(raw.dxf, 'utf8'));
  for (const method of ['toDxf', 'toDXF', 'toDxfString']) {
    if (typeof raw[method] === 'function') {
      const dxf = raw[method]();
      if (looksLikeDxfText(dxf)) return parseDxfBuffer(Buffer.from(dxf, 'utf8'));
    }
  }
  const db = raw.model ?? raw.database ?? raw.db ?? raw;
  return mapLibredwgDatabase(db, { native });
}

function unwrapLibredwgModule(mod) {
  if (!mod) return null;
  const methodNames = [
    'parseDwgBuffer',
    'parseDwg',
    'decodeDwg',
    'readDwg',
    'parse',
    'LibreDwg',
    'dwg_read_data',
    'convertDwgToDxf',
    'dwgToDxf',
  ];
  const hasOwnSurface = methodNames.some((name) => mod[name] !== undefined);
  if (!hasOwnSurface && mod.default) return mod.default;
  return mod;
}

async function invokeLibredwgDecoder(module, buffer) {
  const mod = unwrapLibredwgModule(module);
  if (!mod) throw new Error('libredwg module is empty');

  const ctor = mod.LibreDwg ?? mod.default?.LibreDwg;
  if (ctor) {
    let instance;
    if (typeof ctor.create === 'function') instance = await ctor.create();
    else if (typeof ctor === 'function') instance = new ctor();
    else instance = ctor;

    if (instance && typeof instance.dwg_read_data === 'function' && typeof instance.convert === 'function') {
      const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      const fileType = mod.Dwg_File_Type?.DWG ?? mod.default?.Dwg_File_Type?.DWG ?? 0;
      let pointer;
      let convertError = null;
      let converted = null;
      try {
        pointer = await instance.dwg_read_data(arrayBuffer, fileType);
        if (pointer === undefined || pointer === null) {
          throw new Error('libredwg dwg_read_data failed to read the DWG file');
        }
        try {
          converted = await instance.convert(pointer);
        } catch (error) {
          convertError = error;
        }
      } finally {
        if (pointer !== undefined && pointer !== null && typeof instance.dwg_free === 'function') {
          try {
            await instance.dwg_free(pointer);
          } catch {
            // Freeing the native handle is best-effort; decoding results are already copied.
          }
        }
      }

      if (converted !== undefined && converted !== null) return markLibredwgNative(converted);
      if (typeof instance.dwg_write_dxf === 'function') {
        const dxf = await instance.dwg_write_dxf(arrayBuffer);
        if (dxf !== undefined && dxf !== null) return dxf;
      }
      if (convertError) throw convertError;
      throw new Error('libredwg convert returned no drawing database');
    }

    if (instance) {
      for (const name of ['parseDwgBuffer', 'parseDwg', 'parse', 'readDwg', 'load', 'decode']) {
        if (typeof instance[name] === 'function') {
          const result = await instance[name](buffer);
          if (result !== undefined && result !== null) return result;
        }
      }
    }
  }

  for (const name of ['parseDwgBuffer', 'parseDwg', 'decodeDwg', 'readDwg', 'convertDwgToDxf', 'dwgToDxf']) {
    if (typeof mod[name] === 'function') {
      const result = await mod[name](buffer);
      if (result !== undefined && result !== null) return result;
    }
  }

  if (typeof mod.dwg_read_data === 'function') {
    if (typeof mod._malloc === 'function' && mod.HEAPU8) {
      const pointer = mod._malloc(buffer.length);
      try {
        mod.HEAPU8.set(buffer, pointer);
        const result = await mod.dwg_read_data(pointer, buffer.length);
        if (result !== undefined && result !== null && typeof result === 'object') return result;
      } finally {
        if (typeof mod._free === 'function') mod._free(pointer);
      }
    } else {
      const result = await mod.dwg_read_data(buffer, buffer.length);
      if (result !== undefined && result !== null && typeof result === 'object') return result;
    }
  }

  throw new Error('Unsupported @mlightcad/libredwg-web API surface');
}

async function decodeLibredwgBuffer(module, buffer) {
  const raw = await invokeLibredwgDecoder(module, buffer);
  return normalizeLibredwgOutput(raw);
}

function buildNoBackendError(attempts) {
  return {
    error: 'DWG_BACKEND_UNAVAILABLE',
    format: 'dwg',
    message: 'Cannot decode DWG: neither @mlightcad/libredwg-web (WASM) nor ODAFileConverter is available.',
    attempts,
    howToFix: DWG_HOW_TO_FIX,
  };
}

/**
 * DWG 明文头部是权威版本信息：解码器未给出 acadVersion 时用魔数补全，
 * 同时始终保留魔数与可读版本，避免 summary.acadVersion 全为 null。
 */
function applyAcadVersionHeader(model, headerInfo) {
  if (!model || typeof model !== 'object') return model;
  const header = model.header && typeof model.header === 'object' ? model.header : {};
  const decoded = header.acadVersion ? String(header.acadVersion) : null;
  const magic = headerInfo?.acadVersion ?? null;
  const resolved = decoded || magic;
  return {
    ...model,
    header: {
      ...header,
      acadVersion: resolved,
      acadVersionMagic: magic ?? (decoded && ACAD_MAGIC_PATTERN.test(decoded) ? decoded : null),
      acadVersionName: describeAcadVersion(resolved),
    },
  };
}

async function loadDwgModel(inputPath, deps) {
  const buffer = await readInputFile(inputPath);
  const headerInfo = inspectDwgHeader(buffer);
  if (!headerInfo.ok) return buildInvalidDwgHeaderError(headerInfo);
  const attempts = [];
  let wasmModule = null;
  let wasmError = 'not installed';

  try {
    if (typeof deps.loadLibredwg === 'function') {
      wasmModule = await deps.loadLibredwg();
      if (!wasmModule) wasmError = 'loader returned no module (optional dependency not installed)';
    } else {
      try {
        wasmModule = await import('@mlightcad/libredwg-web');
      } catch (error) {
        wasmError = error?.message || String(error);
        wasmModule = null;
      }
    }
  } catch (error) {
    wasmError = error?.message || String(error);
    wasmModule = null;
  }

  if (wasmModule) {
    try {
      const decoded = await decodeLibredwgBuffer(wasmModule, buffer);
      if (decoded) {
        decoded.format = 'dwg';
        decoded.engine = 'libredwg-wasm';
        const blockDefinitions = decoded.blockDefinitions;
        const finalized = finalizeModel(applyAcadVersionHeader(decoded, headerInfo));
        if (blockDefinitions && typeof blockDefinitions === 'object') {
          finalized.blockDefinitions = blockDefinitions;
        }
        return finalized;
      }
      wasmError = 'libredwg decoder returned no usable drawing data';
    } catch (error) {
      wasmError = error?.message || String(error);
    }
  }
  attempts.push({ engine: 'libredwg-wasm', status: 'unavailable', detail: wasmError });

  const odaConverter = await resolveOdaConverter(deps).catch(() => null);
  if (!odaConverter) {
    attempts.push({
      engine: 'oda-dxf',
      status: 'unavailable',
      detail: 'ODAFileConverter executable not found (checked ODA_FILE_CONVERTER, PATH, and common install locations)',
    });
    return buildNoBackendError(attempts);
  }

  try {
    const converted = await convertWithOda(inputPath, buffer, odaConverter, deps);
    if (converted && !converted.error) return applyAcadVersionHeader(converted, headerInfo);
    return converted;
  } catch (error) {
    attempts.push({ engine: 'oda-dxf', status: 'failed', detail: error?.message || String(error) });
    return {
      error: 'DWG_CONVERSION_FAILED',
      format: 'dwg',
      engine: 'oda-dxf',
      message: `ODAFileConverter failed to convert the DWG file: ${error?.message || error}`,
      attempts,
      howToFix: DWG_HOW_TO_FIX,
    };
  }
}

async function loadCadModel(inputPath, deps) {
  const ext = path.extname(inputPath).toLowerCase();
  if (ext === '.dxf') {
    const buffer = await readInputFile(inputPath);
    try {
      const model = parseDxfBuffer(buffer);
      model.format = 'dxf';
      model.engine = 'dxf-native';
      const magic = parseAcadVersionMagic(buffer);
      model.header.acadVersionName = describeAcadVersion(model.header.acadVersion) ?? magic?.acadVersionName ?? null;
      return model;
    } catch (error) {
      return { error: 'DXF_PARSE_FAILED', format: 'dxf', message: error?.message || String(error) };
    }
  }
  if (ext === '.dwg') return loadDwgModel(inputPath, deps);
  return {
    error: 'UNSUPPORTED_FORMAT',
    message: `Unsupported CAD format "${ext || '(none)'}". Supported formats: .dxf, .dwg`,
  };
}

function buildSummary(model) {
  const layers = [...model.layers].sort((a, b) => (b.entityCount - a.entityCount) || a.name.localeCompare(b.name));
  const blocks = [...model.blocks].sort((a, b) => (b.entityCount - a.entityCount) || a.name.localeCompare(b.name));
  return {
    format: model.format,
    engine: model.engine,
    acadVersion: model.header.acadVersion ?? null,
    acadVersionName: model.header.acadVersionName ?? null,
    units: model.header.units ?? null,
    bbox: roundBbox(model.bbox, 3),
    layerCount: model.layers.length,
    layers: layers.slice(0, 30).map((layer) => ({
      name: layer.name,
      entityCount: layer.entityCount,
      textCount: layer.textCount,
      color: layer.color,
    })),
    topBlocks: blocks.slice(0, 20).map((block) => ({
      name: block.name,
      entityCount: block.entityCount,
    })),
    counts: { ...model.counts },
    spaces: summarizeSpaces(model),
  };
}

function cadViewports(model) {
  const raw = Array.isArray(model?.viewports) ? model.viewports : [];
  if (!raw.length) return [];
  const normalized = [];
  const pending = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if ('paperBbox' in entry || 'isOverallPaperViewport' in entry) normalized.push(entry);
    else pending.push(entry);
  }
  return [...normalized, ...extractViewports(pending)];
}

/** Raw HATCH entities (DXF records or libredwg entities) ready for extractHatchLoops. */
function cadHatches(model) {
  return Array.isArray(model?.hatches) ? model.hatches.filter((item) => item && typeof item === 'object') : [];
}

/** Raw LEADER / MLEADER entities usable by findNearestLeaderTip. */
function cadLeaders(model) {
  return Array.isArray(model?.leaders) ? model.leaders.filter((item) => item && typeof item === 'object') : [];
}

/** Entities that carry text/geometry/inserts, in a stable model order. */
function cadEntityList(model) {
  return [
    ...(model.texts ?? []),
    ...(model.attribs ?? []),
    ...(model.dimensions ?? []),
    ...(model.geometry ?? []),
    ...(model.inserts ?? []),
  ];
}

function entitySpace(item) {
  if (item && typeof item.space === 'string' && item.space) return item.space;
  return classifyEntitySpace(item);
}

/**
 * Every entity that belongs to a drawing space: text/geometry/inserts plus the
 * side tables (HATCH / LEADER). `loadCadDatabase` splits exactly this list, so
 * `modelEntities.length + paperEntities.length === spaces.model + spaces.paper`.
 */
function cadSpaceEntities(model) {
  return [...cadEntityList(model), ...cadHatches(model), ...cadLeaders(model)];
}

/**
 * Model-space / paper-space census. Viewport records are counted separately
 * (`viewportCount`), they are not part of `entityCount`.
 */
function summarizeSpaces(model) {
  let modelCount = 0;
  let paperCount = 0;
  for (const item of cadSpaceEntities(model)) {
    if (entitySpace(item) === 'paper') paperCount += 1;
    else modelCount += 1;
  }
  const viewports = cadViewports(model);
  const layouts = new Set();
  for (const viewport of viewports) {
    if (viewport.layout) layouts.add(viewport.layout);
  }
  return {
    model: { entityCount: modelCount },
    paper: {
      entityCount: paperCount,
      layoutCount: layouts.size || (paperCount > 0 ? 1 : 0),
      viewportCount: viewports.filter((viewport) => !viewport.isOverallPaperViewport).length,
    },
  };
}

/** 单组 / 单个合并文本项的硬上限：避免把整排同名标块串成千字长龙。 */
const MERGED_ATTRIB_MAX_ITEMS = 8;
const MERGED_ATTRIB_MAX_TEXT_CHARS = 160;

/** 无 INSERT 实例归属时的空间锚点聚类参数（只做锚点邻域，不做传递闭包）。 */
const MERGED_ATTRIB_FALLBACK_MIN_RADIUS = 12;
const MERGED_ATTRIB_FALLBACK_MAX_RADIUS = 120;
const MERGED_ATTRIB_FALLBACK_HEIGHT_FACTOR = 6;

function handleText(...candidates) {
  for (const candidate of candidates) {
    const value = extractHandle(candidate);
    if (value) return value;
  }
  return '';
}

function insertInstanceHandle(insert) {
  return handleText(insert?.handle, insert?.handleHex, insert?.handle_hex);
}

function attribInstanceHandle(item) {
  return handleText(
    item?.insertHandle,
    item?.insert_handle,
    item?.instanceId,
    item?.instance_id,
    item?.ownerHandle,
    item?.owner_handle,
    item?.ownerhandle,
  );
}

function instanceKeyFromHandle(handle) {
  return handle ? `handle:${handle.toUpperCase()}` : null;
}

function entityPointDistance(a, b) {
  const ax = Number(a?.x);
  const ay = Number(a?.y);
  const bx = Number(b?.x);
  const by = Number(b?.y);
  if (![ax, ay, bx, by].every(Number.isFinite)) return Number.POSITIVE_INFINITY;
  return Math.hypot(ax - bx, ay - by);
}

function attribFallbackRadius(item) {
  const height = Number(item?.height);
  const basis = Number.isFinite(height) && height > 0 ? height : 2.5;
  return Math.min(
    MERGED_ATTRIB_FALLBACK_MAX_RADIUS,
    Math.max(MERGED_ATTRIB_FALLBACK_MIN_RADIUS, basis * MERGED_ATTRIB_FALLBACK_HEIGHT_FACTOR),
  );
}

function attribBelongsToInsert(insert, attrib) {
  const insertBlock = insert?.name ? String(insert.name).trim().toLowerCase() : '';
  const attribBlock = attrib?.block ? String(attrib.block).trim().toLowerCase() : '';
  if (insertBlock && attribBlock) return insertBlock === attribBlock;
  if (insertBlock || attribBlock) {
    return entityPointDistance(insert, attrib) <= attribFallbackRadius(attrib);
  }
  return true;
}

function collectAttribInstanceGroups(model) {
  const attribs = [...(model.attribs || [])].filter(Boolean).sort((a, b) => a.seq - b.seq);
  const inserts = [...(model.inserts || [])].filter(Boolean).sort((a, b) => a.seq - b.seq);
  const otherItems = [
    ...(model.texts || []),
    ...(model.dimensions || []),
    ...(model.geometry || []),
  ].filter((item) => item && Number.isFinite(item.seq));

  const insertByHandle = new Map();
  for (const insert of inserts) {
    const key = instanceKeyFromHandle(insertInstanceHandle(insert));
    if (key && !insertByHandle.has(key)) insertByHandle.set(key, insert);
  }

  const timeline = [...inserts, ...attribs, ...otherItems]
    .filter((item) => item && Number.isFinite(item.seq))
    .sort((a, b) => a.seq - b.seq);

  const groups = [];
  const groupsByKey = new Map();
  const unattached = [];
  let activeGroup = null;
  let activeInsert = null;

  const getOrCreateGroup = (key, insert, seed) => {
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        insert: insert ?? null,
        items: [],
      };
      groupsByKey.set(key, group);
      groups.push(group);
    } else if (!group.insert && insert) {
      group.insert = insert;
    }
    if (seed) {
      group.insert = group.insert ?? insertByHandle.get(key) ?? null;
    }
    return group;
  };

  for (const item of timeline) {
    if (item.kind === 'insert') {
      const key = instanceKeyFromHandle(insertInstanceHandle(item)) ?? `seq:${item.seq}`;
      activeGroup = getOrCreateGroup(key, item, null);
      activeInsert = item;
      continue;
    }
    if (item.kind === 'attrib') {
      const explicitKey = instanceKeyFromHandle(attribInstanceHandle(item));
      if (explicitKey) {
        const group = getOrCreateGroup(explicitKey, insertByHandle.get(explicitKey) ?? null, item);
        const text = String(item.text ?? '').trim();
        if (text) group.items.push(item);
        activeGroup = group;
        activeInsert = group.insert ?? null;
        continue;
      }
      if (activeGroup && activeInsert && attribBelongsToInsert(activeInsert, item)) {
        const text = String(item.text ?? '').trim();
        if (text) activeGroup.items.push(item);
        continue;
      }
      unattached.push(item);
      activeGroup = null;
      activeInsert = null;
      continue;
    }
    activeGroup = null;
    activeInsert = null;
  }

  return { groups, unattached };
}

function attribFallbackCompatible(a, b) {
  const blockA = a?.block ? String(a.block).trim().toLowerCase() : '';
  const blockB = b?.block ? String(b.block).trim().toLowerCase() : '';
  if (blockA !== blockB) return false;
  const layerA = a?.layer ? String(a.layer).trim().toLowerCase() : '';
  const layerB = b?.layer ? String(b.layer).trim().toLowerCase() : '';
  return layerA === layerB;
}

function clusterUnattachedAttribs(unattached) {
  const candidates = unattached
    .filter((item) => {
      const text = String(item.text ?? '').trim();
      return text && text.length <= MERGED_ATTRIB_MAX_TEXT_CHARS;
    })
    .sort((a, b) => a.seq - b.seq);
  const used = new Set();
  const groups = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const anchor = candidates[i];
    if (used.has(anchor)) continue;
    used.add(anchor);
    const anchorText = String(anchor.text ?? '').trim();
    const radius = attribFallbackRadius(anchor);
    const nearby = [];
    for (let j = 0; j < candidates.length; j += 1) {
      if (i === j) continue;
      const candidate = candidates[j];
      if (used.has(candidate)) continue;
      if (!attribFallbackCompatible(anchor, candidate)) continue;
      const distance = entityPointDistance(anchor, candidate);
      if (!Number.isFinite(distance) || distance > radius) continue;
      nearby.push({ item: candidate, distance, order: j, text: String(candidate.text ?? '').trim() });
    }
    nearby.sort((a, b) => a.distance - b.distance || a.order - b.order);

    const items = [anchor];
    let chars = anchorText.length;
    for (const entry of nearby) {
      if (items.length >= MERGED_ATTRIB_MAX_ITEMS) break;
      if (chars + 1 + entry.text.length > MERGED_ATTRIB_MAX_TEXT_CHARS) continue;
      items.push(entry.item);
      used.add(entry.item);
      chars += 1 + entry.text.length;
    }
    if (items.length >= 2) {
      items.sort((a, b) => a.seq - b.seq);
      groups.push({ items, insert: null });
    }
  }
  return groups;
}

function chunkAttribItems(items) {
  const chunks = [];
  let current = [];
  let chars = 0;

  for (const item of items) {
    const text = String(item.text ?? '').trim();
    if (!text || text.length > MERGED_ATTRIB_MAX_TEXT_CHARS) continue;
    const nextLength = current.length === 0 ? text.length : chars + 1 + text.length;
    if (
      current.length > 0
      && (current.length >= MERGED_ATTRIB_MAX_ITEMS || nextLength > MERGED_ATTRIB_MAX_TEXT_CHARS)
    ) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars = current.length === 1 ? text.length : chars + 1 + text.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function attribTokenRank(text) {
  const value = String(text ?? '').trim();
  if (!value) return 3;
  if (value.length <= 24 && /^[A-Za-z][A-Za-z0-9_-]*$/.test(value)) return 0;
  if (value.length <= 24 && /^\d+(?:[._-]\d+)*$/.test(value)) return 1;
  return 2;
}

function normalizeAttribTokenOrder(texts) {
  return texts
    .map((text, index) => ({ text, index, rank: attribTokenRank(text) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.text);
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function buildMergedAttribItem(items, insert) {
  const texts = items.map((item) => String(item.text ?? '').trim()).filter(Boolean);
  if (texts.length < 2) return null;
  const naturalText = texts.join('-');
  if (naturalText.length > MERGED_ATTRIB_MAX_TEXT_CHARS) return null;
  const canonicalTexts = normalizeAttribTokenOrder(texts);
  const canonicalText = canonicalTexts.join('-');
  const alternates = uniqueStrings([
    naturalText,
    texts.join(' '),
    texts.join(''),
    canonicalText,
    canonicalTexts.join(' '),
    canonicalTexts.join(''),
  ]).filter((value) => value !== naturalText);
  const first = items[0];
  return {
    kind: 'attrib',
    type: 'ATTRIB',
    layer: first.layer,
    source: 'merged-attrib',
    merged: true,
    text: naturalText,
    textAlternates: alternates,
    aliases: canonicalText !== naturalText ? [canonicalText] : [],
    mergedTexts: texts,
    mergedSeqs: items.map((item) => item.seq),
    x: Number.isFinite(insert?.x) ? insert.x : first.x,
    y: Number.isFinite(insert?.y) ? insert.y : first.y,
    height: first.height,
    rotation: first.rotation,
    block: first.block || insert?.name || null,
    tag: first.tag ?? null,
    seq: first.seq - 0.5,
  };
}

/**
 * 施工图块属性常被拆成多条独立 ATTRIB（如 `MT` 与 `12`），单条搜索 `MT-12` 会漏。
 * 这里严格按单个 INSERT 实例聚合（优先 insertHandle / ownerHandle，其次序列紧邻），
 * 无实例归属时仅做锚点邻域聚类，并限制单组条目数与合并文本长度。
 */
export function buildMergedAttribItems(model) {
  if (!model || typeof model !== 'object') return [];
  const { groups, unattached } = collectAttribInstanceGroups(model);
  const merged = [];
  const emit = (items, insert) => {
    const item = buildMergedAttribItem(items, insert);
    if (item) merged.push(item);
  };

  for (const group of groups) {
    for (const chunk of chunkAttribItems(group.items)) {
      if (chunk.length >= 2) emit(chunk, group.insert);
    }
  }
  for (const group of clusterUnattachedAttribs(unattached)) {
    if (group.items.length >= 2) emit(group.items, group.insert);
  }
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

function textHaystack(item) {
  const parts = [item.text ?? '', item.tag ?? ''];
  if (Array.isArray(item.textAlternates)) parts.push(...item.textAlternates);
  if (Array.isArray(item.aliases)) parts.push(...item.aliases);
  return parts.join('\n').toLowerCase();
}

const LEADER_TIP_MAX_DISTANCE = 2000;

/** Split `--queries "A,B,C"` (also accepts `;` / `|`) into a deduped keyword list. */
function parseQueriesFlag(raw) {
  if (raw === undefined || raw === null) return [];
  const seen = new Set();
  const list = [];
  for (const part of String(raw).split(/[,;|]/)) {
    const keyword = part.trim();
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    list.push(keyword);
  }
  return list;
}

function nearestLeaderTip(model, item) {
  const leaders = cadLeaders(model);
  if (!leaders.length) return null;
  const space = entitySpace(item);
  const tip = findNearestLeaderTip({ x: item.x, y: item.y, space }, leaders, LEADER_TIP_MAX_DISTANCE);
  if (!tip) return null;
  return {
    x: roundNum(tip.arrowTip.x, 3),
    y: roundNum(tip.arrowTip.y, 3),
    distance: roundNum(tip.distance, 3),
    layer: tip.layer || null,
  };
}

function buildTextResult(model, flags) {
  const layerFilter = flags.layer ? String(flags.layer).toLowerCase() : null;
  const blockFilter = flags.block ? String(flags.block).toLowerCase() : null;
  const batchQueries = parseQueriesFlag(flags.queries);
  const singleQuery = flags.query ? String(flags.query).trim() : '';
  const queries = batchQueries.length ? batchQueries : (singleQuery ? [singleQuery] : []);
  const offset = parseIntegerFlag(flags.offset, 0, 0, 'offset');
  const limit = parseIntegerFlag(flags.limit, 100, 1, 'limit');

  const all = [...model.texts, ...model.attribs, ...model.dimensions].sort((a, b) => a.seq - b.seq);
  const matchesFilters = (item) => {
    if (layerFilter && String(item.layer || '').toLowerCase() !== layerFilter) return false;
    if (blockFilter && String(item.block || '').toLowerCase() !== blockFilter) return false;
    return true;
  };
  const collect = (queryFilter) => {
    const needle = queryFilter ? queryFilter.toLowerCase() : null;
    const filtered = all.filter((item) => {
      if (!matchesFilters(item)) return false;
      if (needle && !textHaystack(item).includes(needle)) return false;
      return true;
    });
    // 关键词检索时才补充同块 ATTRIB 合并项：仅当成员属性都没单独命中时返回，避免重复噪音。
    if (needle) {
      const matchedSeqs = new Set(filtered.filter((item) => item.kind === 'attrib').map((item) => item.seq));
      const mergedMatches = buildMergedAttribItems(model).filter((item) => {
        if (!matchesFilters(item)) return false;
        if (!textHaystack(item).includes(needle)) return false;
        return !item.mergedSeqs.some((seq) => matchedSeqs.has(seq));
      });
      filtered.push(...mergedMatches);
      filtered.sort((a, b) => a.seq - b.seq);
    }
    return filtered;
  };

  const groups = (queries.length ? queries : [null]).map((query) => ({ query, items: collect(query) }));

  // 单次加载后按关键词分组，同时在顶层返回去重并集（保持向后兼容的分页语义）。
  const union = new Map();
  const matchedQueries = new Map();
  for (const group of groups) {
    for (const item of group.items) {
      union.set(item.seq, item);
      if (!group.query) continue;
      const bucket = matchedQueries.get(item.seq) ?? [];
      if (!bucket.includes(group.query)) bucket.push(group.query);
      matchedQueries.set(item.seq, bucket);
    }
  }
  const filtered = [...union.values()].sort((a, b) => a.seq - b.seq);

  const serialize = (item) => {
    const out = {
      kind: item.kind,
      layer: item.layer,
      text: item.text,
      x: roundNum(item.x, 3),
      y: roundNum(item.y, 3),
      block: item.block ?? null,
      tag: item.tag ?? null,
      space: entitySpace(item),
    };
    if (item.kind === 'dimension' && Number.isFinite(item.measurement)) {
      out.measurement = roundNum(item.measurement, 4);
    }
    if (Number.isFinite(item.height) && item.height > 0) out.height = roundNum(item.height, 3);
    if (item.source) {
      out.source = item.source;
      out.mergedTexts = item.mergedTexts;
    }
    const hits = matchedQueries.get(item.seq);
    if (hits && hits.length) out.matchedQueries = hits;
    const leaderTip = nearestLeaderTip(model, item);
    if (leaderTip) out.leaderTip = leaderTip;
    return out;
  };

  const page = filtered.slice(offset, offset + limit);
  const items = page.map(serialize);

  const result = {
    total: filtered.length,
    offset,
    limit,
    returned: items.length,
    hasMore: offset + items.length < filtered.length,
    items,
  };
  if (flags.queries !== undefined) {
    result.queries = queries;
    result.grouped = groups
      .filter((group) => group.query !== null)
      .map((group) => {
        const pageItems = group.items.slice(offset, offset + limit).map(serialize);
        return {
          query: group.query,
          total: group.items.length,
          returned: pageItems.length,
          hasMore: offset + pageItems.length < group.items.length,
          items: pageItems,
        };
      });
  }
  return result;
}

function serializeQueryItem(item) {
  const base = { type: item.type, layer: item.layer };

  if (item.type === 'LINE') {
    return {
      ...base,
      x1: roundNum(item.x1, 3),
      y1: roundNum(item.y1, 3),
      x2: roundNum(item.x2, 3),
      y2: roundNum(item.y2, 3),
    };
  }
  if (item.type === 'CIRCLE' || item.type === 'ARC') {
    const out = {
      ...base,
      x: roundNum(item.cx ?? item.x, 3),
      y: roundNum(item.cy ?? item.y, 3),
      radius: roundNum(item.radius, 3),
    };
    if (item.type === 'ARC') {
      out.startAngle = roundNum(item.startAngle, 3);
      out.endAngle = roundNum(item.endAngle, 3);
    }
    return out;
  }
  if (item.type === 'LWPOLYLINE' || item.type === 'POLYLINE') {
    const out = {
      ...base,
      points: (item.points || []).map(([x, y]) => [roundNum(x, 3), roundNum(y, 3)]),
      closed: Boolean(item.closed),
    };
    const bulges = polylineBulges(item);
    if (bulges) out.bulge = bulges;
    return out;
  }
  if (item.type === 'HATCH') {
    return {
      ...base,
      loopCount: item.loopCount ?? 0,
      ...(item.solid ? { solid: true } : {}),
    };
  }

  const out = { ...base };
  if (item.kind === 'text' || item.kind === 'mtext' || item.kind === 'attrib' || item.kind === 'dimension') {
    out.text = item.text;
  }
  if (item.tag) out.tag = item.tag;
  if (item.type === 'INSERT') out.name = item.name;
  if (item.block) out.block = item.block;
  if (Number.isFinite(item.x)) out.x = roundNum(item.x, 3);
  if (Number.isFinite(item.y)) out.y = roundNum(item.y, 3);
  if (Number.isFinite(item.measurement)) out.measurement = roundNum(item.measurement, 4);
  return out;
}

/** Rounded bulge list for a polyline item, or null when every bulge is zero. */
function polylineBulges(item) {
  const vertices = Array.isArray(item.vertices) ? item.vertices : null;
  if (!vertices || !vertices.length) return null;
  const bulges = vertices.map((vertex) => roundNum(vertex?.bulge ?? 0, 6));
  if (!bulges.some((bulge) => Math.abs(bulge) > 1e-12)) return null;
  return bulges;
}

/** Split `--types "ARC,CIRCLE"` into an uppercase type set (null when empty). */
function parseTypesFlag(raw) {
  if (raw === undefined || raw === null) return null;
  const list = String(raw)
    .split(/[,;|]/)
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean);
  return list.length ? new Set(list) : null;
}

/** Present HATCH entities as query items so `--types HATCH` can list them. */
function hatchQueryItem(hatch, index) {
  const loops = extractHatchLoops(hatch);
  const bbox = computeBboxLoops(loops);
  return {
    kind: 'hatch',
    type: 'HATCH',
    layer: (typeof hatch.layer === 'string' && hatch.layer.trim()) || '0',
    space: entitySpace(hatch),
    loopCount: loops.length,
    solid: hatch.solid === true,
    x: bbox ? roundNum((bbox.minX + bbox.maxX) / 2, 3) : undefined,
    y: bbox ? roundNum((bbox.minY + bbox.maxY) / 2, 3) : undefined,
    seq: 1000000 + index,
  };
}

function computeBboxLoops(loops) {
  const points = [];
  for (const loop of loops) {
    if (Array.isArray(loop?.samplePoints)) points.push(...loop.samplePoints);
  }
  return computeBbox(points.map((point) => ({ x: point.x, y: point.y })));
}

function buildQueryResult(model, flags) {
  const layerFilter = flags.layer ? String(flags.layer).toLowerCase() : null;
  const blockFilter = flags.block ? String(flags.block).toLowerCase() : null;
  const typeFilter = flags.type ? String(flags.type).trim().toUpperCase() : null;
  const typeFilters = parseTypesFlag(flags.types) ?? (typeFilter ? new Set([typeFilter]) : null);
  const bboxFilter = flags.bbox ? parseBboxValue(flags.bbox) : null;
  const limit = parseIntegerFlag(flags.limit, 100, 1, 'limit');
  const offset = parseIntegerFlag(flags.offset, 0, 0, 'offset');

  const all = [
    ...model.texts,
    ...model.attribs,
    ...model.dimensions,
    ...model.geometry,
    ...model.inserts,
    ...cadHatches(model).map(hatchQueryItem),
  ].sort((a, b) => a.seq - b.seq);

  const filtered = [];
  for (const item of all) {
    if (layerFilter && String(item.layer || '').toLowerCase() !== layerFilter) continue;
    if (typeFilters && !typeFilters.has(String(item.type || '').toUpperCase())) continue;
    if (blockFilter) {
      const blockName = item.block ?? (item.type === 'INSERT' ? item.name : null);
      if (!blockName || String(blockName).toLowerCase() !== blockFilter) continue;
    }
    if (bboxFilter) {
      const itemBbox = computeBbox([item]);
      if (!itemBbox || !bboxesOverlap(itemBbox, bboxFilter)) continue;
    }
    filtered.push(item);
  }

  const page = filtered.slice(offset, offset + limit);
  const items = page.map(serializeQueryItem);
  return {
    total: filtered.length,
    returned: items.length,
    hasMore: offset + items.length < filtered.length,
    items,
  };
}

const VIEWPORT_COMPACT_KEYS = [
  'id',
  'number',
  'isOverallPaperViewport',
  'layout',
  'paperCenter',
  'paperWidth',
  'paperHeight',
  'viewCenter',
  'viewTarget',
  'viewHeight',
  'twistAngle',
  'scale',
  'layer',
  'space',
];

function compactViewport(viewport) {
  const out = {};
  for (const key of VIEWPORT_COMPACT_KEYS) {
    const value = viewport[key];
    if (value === undefined || value === null || value === '') continue;
    out[key] = typeof value === 'number' ? roundNum(value, 6) : value;
  }
  if (!out.space) out.space = 'paper';
  return out;
}

function parsePointFlag(value, flagName) {
  const parts = String(value).split(',').map((part) => Number(part.trim()));
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
    throw usageError(`--${flagName} must be two comma-separated numbers: x,y`);
  }
  return { x: parts[0], y: parts[1] };
}

function buildViewportsResult(model, flags) {
  const viewports = cadViewports(model);
  const result = {
    total: viewports.length,
    mappedViewportCount: viewports.filter((viewport) => !viewport.isOverallPaperViewport && viewport.scale > 0 && viewport.paperBbox).length,
    viewports: viewports.map(compactViewport),
  };
  if (flags['map-point'] !== undefined) {
    const point = parsePointFlag(flags['map-point'], 'map-point');
    const mapped = mapPaperPointToModel(point, viewports);
    result.mapPoint = {
      paperPoint: { x: roundNum(point.x, 3), y: roundNum(point.y, 3) },
      matched: Boolean(mapped.matched),
      modelPoint: mapped.modelPoint
        ? { x: roundNum(mapped.modelPoint.x, 3), y: roundNum(mapped.modelPoint.y, 3) }
        : null,
      viewport: mapped.viewport ? compactViewport(mapped.viewport) : null,
    };
  }
  return result;
}

/** Drawing unit → `mm` | `cm` | `m` (area flags); falls back to `mm`. */
function areaUnitOf(model, flags) {
  if (flags.unit !== undefined) return String(flags.unit).trim().toLowerCase();
  const units = String(model?.header?.units ?? '').toLowerCase();
  if (units.startsWith('millimet') || units === 'mm') return 'mm';
  if (units.startsWith('centimet') || units === 'cm') return 'cm';
  if (units === 'meters' || units === 'meter' || units === 'm') return 'm';
  return 'mm';
}

/**
 * Close-polyline loops: every closed LWPOLYLINE/POLYLINE with >= 3 vertices and
 * a positive area becomes one loop (bulges honoured through computePolylineLoopArea).
 */
function polylineLoops(model, typeSet) {
  const loops = [];
  for (const item of model.geometry ?? []) {
    const type = String(item?.type ?? '').toUpperCase();
    if (type !== 'LWPOLYLINE' && type !== 'POLYLINE') continue;
    if (typeSet && !typeSet.has(type)) continue;
    if (!item.closed) continue;
    const vertices = Array.isArray(item.vertices) && item.vertices.length
      ? item.vertices
      : (item.points ?? []).map((point) => ({ x: point[0], y: point[1], bulge: 0 }));
    if (vertices.length < 3) continue;
    const computed = computePolylineLoopArea(vertices, true);
    if (!computed || !(computed.area > 0) || computed.samplePoints.length < 3) continue;
    loops.push({
      area: computed.area,
      signedArea: computed.signedArea,
      bbox: computed.bbox,
      samplePoints: computed.samplePoints,
      vertices: computed.samplePoints.map((point) => ({ x: point.x, y: point.y, bulge: 0 })),
      layer: item.layer ?? '',
    });
  }
  return loops;
}

function hatchLoops(model, typeSet) {
  if (typeSet && !typeSet.has('HATCH')) return [];
  const loops = [];
  for (const hatch of cadHatches(model)) {
    const layer = (typeof hatch.layer === 'string' && hatch.layer.trim()) || '0';
    for (const loop of extractHatchLoops(hatch)) {
      loops.push({ ...loop, layer: loop.layer || layer });
    }
  }
  return loops;
}

function buildAreaResult(model, flags) {
  const requestedTypes = parseTypesFlag(flags.types);
  const typeSet = requestedTypes ?? new Set(['LWPOLYLINE', 'POLYLINE', 'HATCH']);
  const unit = areaUnitOf(model, flags);
  const bboxFilter = flags.bbox ? parseBboxValue(flags.bbox) : null;
  const loops = [
    ...polylineLoops(model, typeSet),
    ...hatchLoops(model, typeSet),
  ];
  const net = computeNetArea(loops, {
    unit,
    ...(flags.layer ? { layer: flags.layer } : {}),
    ...(bboxFilter ? { bbox: [bboxFilter.minX, bboxFilter.minY, bboxFilter.maxX, bboxFilter.maxY] } : {}),
  });
  return {
    unit: net.unit,
    scaleToSqm: net.scaleToSqm,
    loopCount: loops.length,
    grossAreaRaw: roundNum(net.grossAreaRaw, 4),
    holeAreaRaw: roundNum(net.holeAreaRaw, 4),
    netAreaRaw: roundNum(net.netAreaRaw, 4),
    netAreaSqm: roundNum(net.netAreaSqm, 6),
    regions: net.regions.slice(0, 50).map((region) => ({
      role: region.role,
      areaRaw: roundNum(region.areaRaw, 4),
      areaSqm: region.areaSqm,
      layer: region.layer,
      bbox: roundBbox(region.bbox, 3),
    })),
    warnings: net.warnings,
  };
}

async function renderSvg(model, flags, deps) {
  const width = parseIntegerFlag(flags.width, 1200, 1, 'width');
  const height = parseIntegerFlag(flags.height, 800, 1, 'height');
  const layerFilter = flags.layer ? String(flags.layer).toLowerCase() : null;
  const requestedBbox = flags.bbox ? parseBboxValue(flags.bbox) : null;
  const layerMatches = (item) => !layerFilter || String(item.layer || '').toLowerCase() === layerFilter;

  let geometry = model.geometry.filter(layerMatches);
  let textItems = [...model.texts, ...model.attribs, ...model.dimensions].filter(layerMatches);

  if (requestedBbox) {
    geometry = geometry.filter((item) => {
      const itemBbox = computeBbox([item]);
      return itemBbox && bboxesOverlap(itemBbox, requestedBbox);
    });
    textItems = textItems.filter((item) => {
      const itemBbox = computeBbox([item]);
      return itemBbox && bboxesOverlap(itemBbox, requestedBbox);
    });
  }

  let viewBbox = requestedBbox;
  if (!viewBbox) {
    viewBbox = computeBbox(geometry) || computeBbox(textItems) || model.bbox;
    if (!viewBbox) viewBbox = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    const spanX = viewBbox.maxX - viewBbox.minX;
    const spanY = viewBbox.maxY - viewBbox.minY;
    const padX = spanX > 0 ? spanX * 0.02 : 5;
    const padY = spanY > 0 ? spanY * 0.02 : 5;
    viewBbox = {
      minX: viewBbox.minX - padX,
      minY: viewBbox.minY - padY,
      maxX: viewBbox.maxX + padX,
      maxY: viewBbox.maxY + padY,
    };
  }

  const viewWidth = Math.max(viewBbox.maxX - viewBbox.minX, 1e-6);
  const viewHeight = Math.max(viewBbox.maxY - viewBbox.minY, 1e-6);
  const strokeWidth = Math.max(viewWidth, viewHeight) * 0.0012;
  const layerMap = new Map(model.layers.map((layer) => [layer.name, layer]));

  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${formatNumber(viewBbox.minX)} ${formatNumber(-viewBbox.maxY)} ${formatNumber(viewWidth)} ${formatNumber(viewHeight)}" preserveAspectRatio="xMidYMid meet">`,
  );
  parts.push(
    `<rect x="${formatNumber(viewBbox.minX)}" y="${formatNumber(-viewBbox.maxY)}" width="${formatNumber(viewWidth)}" height="${formatNumber(viewHeight)}" fill="#ffffff"/>`,
  );
  parts.push(`<g fill="none" stroke-width="${formatNumber(strokeWidth)}" stroke-linecap="round" stroke-linejoin="round">`);

  let renderedEntities = 0;
  for (const item of geometry) {
    const stroke = `stroke="${resolveItemColor(item, layerMap)}"`;
    if (item.type === 'LINE') {
      parts.push(
        `<line x1="${formatNumber(item.x1)}" y1="${formatNumber(-item.y1)}" x2="${formatNumber(item.x2)}" y2="${formatNumber(-item.y2)}" ${stroke}/>`,
      );
      renderedEntities += 1;
    } else if (item.type === 'LWPOLYLINE' || item.type === 'POLYLINE') {
      if (!Array.isArray(item.points) || item.points.length < 2) continue;
      const points = item.points.map(([x, y]) => `${formatNumber(x)},${formatNumber(-y)}`);
      if (item.closed) {
        points.push(`${formatNumber(item.points[0][0])},${formatNumber(-item.points[0][1])}`);
      }
      parts.push(`<polyline points="${points.join(' ')}" ${stroke}/>`);
      renderedEntities += 1;
    } else if (item.type === 'CIRCLE') {
      const cx = item.cx ?? item.x;
      const cy = item.cy ?? item.y;
      parts.push(`<circle cx="${formatNumber(cx)}" cy="${formatNumber(-cy)}" r="${formatNumber(item.radius)}" ${stroke}/>`);
      renderedEntities += 1;
    } else if (item.type === 'ARC') {
      const cx = item.cx ?? item.x;
      const cy = item.cy ?? item.y;
      const radius = item.radius;
      if (![cx, cy, radius, item.startAngle, item.endAngle].every(Number.isFinite)) continue;
      const startRad = item.startAngle * Math.PI / 180;
      const endRad = item.endAngle * Math.PI / 180;
      const sx = cx + radius * Math.cos(startRad);
      const sy = cy + radius * Math.sin(startRad);
      const ex = cx + radius * Math.cos(endRad);
      const ey = cy + radius * Math.sin(endRad);
      let sweep = ((item.endAngle - item.startAngle) % 360 + 360) % 360;
      if (sweep === 0) sweep = 360;
      const largeArc = sweep > 180 ? 1 : 0;
      parts.push(
        `<path d="M ${formatNumber(sx)} ${formatNumber(-sy)} A ${formatNumber(radius)} ${formatNumber(radius)} 0 ${largeArc} 0 ${formatNumber(ex)} ${formatNumber(-ey)}" ${stroke}/>`,
      );
      renderedEntities += 1;
    }
  }
  parts.push('</g>');

  parts.push('<g font-family="Arial, \'Noto Sans CJK SC\', \'Microsoft YaHei\', sans-serif">');
  for (const item of textItems) {
    const rawText = String(item.text ?? '').trim();
    if (!rawText) continue;
    const x = Number.isFinite(item.x) ? item.x : 0;
    const y = Number.isFinite(item.y) ? item.y : 0;
    const fallbackHeight = Math.max(viewWidth, viewHeight) / 60;
    const rawHeight = Number.isFinite(item.height) && item.height > 0 ? item.height : fallbackHeight;
    const fontSize = Math.min(
      Math.max(rawHeight, Math.max(viewWidth, viewHeight) / 160),
      Math.max(viewWidth, viewHeight) / 12,
    );
    const color = resolveItemColor(item, layerMap);
    const rotation = Number.isFinite(item.rotation) && item.rotation !== 0
      ? ` transform="rotate(${formatNumber(-item.rotation)} ${formatNumber(x)} ${formatNumber(-y)})"`
      : '';
    const lines = rawText.split('\n');
    const content = lines
      .map((line, index) => (
        index === 0
          ? escapeXml(line)
          : `<tspan x="${formatNumber(x)}" dy="1.2em">${escapeXml(line)}</tspan>`
      ))
      .join('');
    parts.push(
      `<text x="${formatNumber(x)}" y="${formatNumber(-y)}" font-size="${formatNumber(fontSize)}" fill="${color}"${rotation}>${content}</text>`,
    );
    renderedEntities += 1;
  }
  parts.push('</g>');
  parts.push('</svg>');

  let svg = `${parts.join('\n')}\n`;
  const markers = flags.markers !== undefined ? parseMarkersArg(flags.markers) : [];
  if (markers.length) {
    // SVG 渲染已把 CAD y 取反（y_svg = -y_cad），markers 必须做同样变换再注入。
    svg = injectSvgMarkers(svg, markers.map((marker) => ({ x: marker.x, y: -marker.y, label: marker.label })));
  }
  const viewBox = `${formatNumber(viewBbox.minX)} ${formatNumber(-viewBbox.maxY)} ${formatNumber(viewWidth)} ${formatNumber(viewHeight)}`;

  const requestedFormat = flags.format !== undefined ? String(flags.format).trim().toLowerCase() : 'svg';
  if (requestedFormat !== 'svg' && requestedFormat !== 'png') {
    throw usageError('--format must be either "svg" or "png"');
  }

  // --dry-run：只在内存中完成 SVG 组装与校验，不落盘（适配只读验收环境）。
  if (flags['dry-run']) {
    return {
      dryRun: true,
      bytes: Buffer.byteLength(svg, 'utf8'),
      viewBox,
      elementCount: renderedEntities,
      ...(markers.length ? { markerCount: markers.length } : {}),
      ...(requestedFormat === 'png' ? { requestedFormat: 'png' } : {}),
    };
  }

  if (!flags.out) {
    return { error: 'USAGE', message: 'render requires --out <path> (or pass --dry-run to validate the SVG in memory only)' };
  }

  const resolvedDeps = getDeps(deps);
  const outPath = path.resolve(resolvedDeps.cwd || process.cwd(), flags.out);
  const svgPath = requestedFormat === 'png'
    ? `${outPath.replace(/\.png$/i, '')}.svg`
    : outPath;
  await fsp.mkdir(path.dirname(svgPath), { recursive: true });
  await fsp.writeFile(svgPath, svg, 'utf8');

  const base = {
    width,
    height,
    renderedEntities,
    bbox: roundBbox(viewBbox, 4),
    ...(markers.length ? { markerCount: markers.length } : {}),
  };

  if (requestedFormat !== 'png') return { outPath: svgPath, ...base };

  const pngOutPath = outPath.toLowerCase().endsWith('.png') ? outPath : `${outPath}.png`;
  const raster = tryRasterizeSvgToPng(svgPath, pngOutPath, {
    ...resolvedDeps,
    width: resolvedDeps.width ?? width,
    height: resolvedDeps.height ?? height,
  });
  if (raster?.ok) {
    return { outPath: pngOutPath, format: 'png', renderer: raster.renderer, svgFallbackPath: svgPath, ...base };
  }
  return {
    outPath: svgPath,
    format: 'svg',
    requestedFormat: 'png',
    svgFallbackPath: svgPath,
    pngFallbackReason: raster?.reason ?? 'no-svg-rasterizer-available',
    installHint: raster?.installHint ?? null,
    ...base,
  };
}

/**
 * Single-pass CAD loader for programmatic callers (Agents / the SDK).
 *
 * Returns the unified model split by drawing side so a caller never has to
 * decode twice:
 * `{ format, filePath, acadVersion, acadVersionName, layers, blocks,
 *    modelEntities, paperEntities, viewports, hatches, leaders, attribs,
 *    spaces, raw }`
 *
 * `raw` is the full unified model (texts / dimensions / geometry / inserts /
 * counts / bbox) and `modelEntities` / `paperEntities` are the same entities
 * partitioned by `classifyEntitySpace`.
 */
export async function loadCadDatabase(filePath, deps = {}) {
  const resolvedDeps = getDeps(deps);
  const inputPath = path.resolve(resolvedDeps.cwd || process.cwd(), filePath);
  let model;
  try {
    model = await loadCadModel(inputPath, resolvedDeps);
  } catch (error) {
    // Same structured-error contract as `run()`: never throw at the caller.
    if (error?.cliCode) {
      return { error: error.cliCode, message: error.message, path: inputPath };
    }
    return { error: 'INSPECT_FAILED', message: error?.message || String(error) };
  }
  if (!model || model.error) return model;

  const entities = cadSpaceEntities(model);
  const modelEntities = [];
  const paperEntities = [];
  for (const item of entities) {
    if (entitySpace(item) === 'paper') paperEntities.push(item);
    else modelEntities.push(item);
  }

  return {
    format: model.format,
    filePath: inputPath,
    acadVersion: model.header?.acadVersion ?? null,
    acadVersionName: model.header?.acadVersionName ?? null,
    layers: model.layers ?? [],
    blocks: model.blocks ?? [],
    modelEntities,
    paperEntities,
    viewports: cadViewports(model),
    hatches: cadHatches(model),
    leaders: cadLeaders(model),
    attribs: model.attribs ?? [],
    spaces: summarizeSpaces(model),
    raw: model,
  };
}

/**
 * Try converting a DWG file to a DXF file inside `outDir` using ODAFileConverter.
 * Returns `{ ok: true, dxfPath, converter }` on success, or `{ ok: false, reason, ... }` otherwise.
 */
export async function tryConvertDwgToDxfWithOda(filePath, outDir, deps = {}) {
  const resolvedDeps = getDeps(deps);
  const inputPath = path.resolve(resolvedDeps.cwd || process.cwd(), filePath);
  let buffer;
  try {
    buffer = await readInputFile(inputPath);
  } catch (error) {
    return {
      ok: false,
      reason: error?.cliCode || 'FILE_READ_FAILED',
      message: error?.message || String(error),
    };
  }
  const headerInfo = inspectDwgHeader(buffer);
  if (!headerInfo.ok) {
    return { ok: false, reason: 'DWG_INVALID_HEADER', ...buildInvalidDwgHeaderError(headerInfo) };
  }
  const converter = await resolveOdaConverter(resolvedDeps).catch(() => null);
  if (!converter) {
    return {
      ok: false,
      reason: 'ODA_UNAVAILABLE',
      message: 'ODAFileConverter executable not found',
    };
  }
  const tmpRoot = resolvedDeps.tmpdir || os.tmpdir();
  const inDir = await fsp.mkdtemp(path.join(tmpRoot, 'doc-cad-oda-in-'));
  try {
    await fsp.mkdir(outDir, { recursive: true });
    const fileName = path.basename(inputPath);
    const tempInput = path.join(inDir, fileName);
    await fsp.writeFile(tempInput, buffer);

    let convertedPath = null;
    if (typeof converter === 'function') {
      const returned = await converter({
        inputPath: tempInput,
        inDir,
        outDir,
        fileName,
        targetVersion: 'ACAD2018',
        outputFormat: 'DXF',
        recurse: '0',
        audit: '1',
      });
      if (typeof returned === 'string' && returned) convertedPath = returned;
    } else {
      const runExecFile = resolvedDeps.execFile || execFileAsync;
      await runExecFile(
        converter,
        [inDir, outDir, 'ACAD2018', 'DXF', '0', '1', fileName],
        {
          timeout: resolvedDeps.convertTimeoutMs || 120000,
          windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
    }

    if (!convertedPath || !(await fileExists(convertedPath))) {
      convertedPath = await findConvertedDxf(outDir, fileName);
    }
    if (!convertedPath) {
      return {
        ok: false,
        reason: 'ODA_FAILED',
        message: `ODAFileConverter produced no DXF output in ${outDir}`,
      };
    }
    return {
      ok: true,
      dxfPath: convertedPath,
      converter: typeof converter === 'function' ? 'custom' : converter,
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'ODA_FAILED',
      message: error?.message || String(error),
    };
  } finally {
    await fsp.rm(inDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Export a JSON-serializable render scene (including `blockDefinitions`) from a DWG/DXF file
 * so `render-cad.py --scene-json` can render it without duplicating decoding logic.
 */
export async function exportDwgRenderScene(filePath, deps = {}) {
  const db = await loadCadDatabase(filePath, deps);
  if (!db || db.error) return db;
  const raw = db.raw || {};
  return {
    format: db.format,
    engine: raw.engine ?? null,
    filePath: db.filePath,
    acadVersion: db.acadVersion,
    acadVersionName: db.acadVersionName,
    header: raw.header ?? {},
    bbox: raw.bbox ?? null,
    layers: raw.layers ?? [],
    blocks: raw.blocks ?? [],
    blockDefinitions: raw.blockDefinitions ?? {},
    geometry: raw.geometry ?? [],
    texts: raw.texts ?? [],
    attribs: raw.attribs ?? [],
    dimensions: raw.dimensions ?? [],
    hatches: raw.hatches ?? [],
    inserts: raw.inserts ?? [],
    leaders: raw.leaders ?? [],
  };
}

export async function run(argv = [], deps = {}) {
  const resolvedDeps = getDeps(deps);
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    return { error: 'USAGE', message: error.message };
  }

  const { command, file, flags } = parsed;
  if (!command) return { error: 'USAGE', message: 'Missing command', help: HELP_TEXT };
  if (!file) return { error: 'USAGE', message: `Missing input file for "${command}"` };

  const inputPath = path.resolve(resolvedDeps.cwd || process.cwd(), file);
  try {
    if (command === 'summary' || command === 'text' || command === 'query') {
      const model = await loadCadModel(inputPath, resolvedDeps);
      if (model.error) return model;
      if (command === 'summary') return buildSummary(model);
      if (command === 'text') return buildTextResult(model, flags);
      return buildQueryResult(model, flags);
    }
    if (command === 'viewports') {
      const model = await loadCadModel(inputPath, resolvedDeps);
      if (model.error) return model;
      return buildViewportsResult(model, flags);
    }
    if (command === 'area') {
      const model = await loadCadModel(inputPath, resolvedDeps);
      if (model.error) return model;
      return buildAreaResult(model, flags);
    }
    if (command === 'render') {
      if (!flags.out && !flags['dry-run']) {
        return { error: 'USAGE', message: 'render requires --out <path.svg> (or pass --dry-run to validate the SVG in memory only)' };
      }
      const model = await loadCadModel(inputPath, resolvedDeps);
      if (model.error) return model;
      return await renderSvg(model, flags, resolvedDeps);
    }
    return { error: 'USAGE', message: `Unknown command: ${command}`, help: HELP_TEXT };
  } catch (error) {
    if (error?.cliCode) {
      return { error: error.cliCode, message: error.message, path: inputPath };
    }
    return { error: 'INSPECT_FAILED', message: error?.message || String(error) };
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const resolvedDeps = getDeps(deps);
  const writeStdout = resolvedDeps.writeStdout || ((text) => process.stdout.write(text));

  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    writeStdout(`${HELP_TEXT}\n`);
    if (typeof resolvedDeps.setExitCode === 'function') resolvedDeps.setExitCode(0);
    return { exitCode: 0 };
  }

  const result = await run(argv, resolvedDeps);
  writeStdout(`${JSON.stringify(result)}\n`);
  const exitCode = result && result.error ? 1 : 0;
  if (typeof resolvedDeps.setExitCode === 'function') resolvedDeps.setExitCode(exitCode);
  else if (exitCode !== 0) process.exitCode = 1;
  return { exitCode, result };
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? scriptPath.toLowerCase() === entryPath.toLowerCase()
    : scriptPath === entryPath;
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stdout.write(`${JSON.stringify({ error: 'INTERNAL_ERROR', message: error?.message || String(error) })}\n`);
    process.exitCode = 1;
  });
}
