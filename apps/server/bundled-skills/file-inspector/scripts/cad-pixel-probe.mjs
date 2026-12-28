import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function paethPredictor(left, up, upperLeft) {
  const p = left + up - upperLeft;
  const pLeft = Math.abs(p - left);
  const pUp = Math.abs(p - up);
  const pUpperLeft = Math.abs(p - upperLeft);
  if (pLeft <= pUp && pLeft <= pUpperLeft) return left;
  if (pUp <= pUpperLeft) return up;
  return upperLeft;
}

export function readPng(filePath) {
  const file = fs.readFileSync(filePath);
  if (file.length < 8 || !file.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`Not a PNG file: ${filePath}`);
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let transparency = null;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks = [];

  while (offset + 12 <= file.length) {
    const length = file.readUInt32BE(offset);
    const typeBuffer = file.subarray(offset + 4, offset + 8);
    const type = typeBuffer.toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > file.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const data = file.subarray(dataStart, dataEnd);
    const expectedCrc = file.readUInt32BE(dataEnd);
    const actualCrc = crc32(Buffer.concat([typeBuffer, data]));
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG CRC mismatch in ${type} chunk`);
    }

    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid PNG IHDR length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error('Unsupported PNG compression or filter method');
      }
      sawIhdr = true;
    } else if (type === 'PLTE') {
      if (length % 3 !== 0) throw new Error('Invalid PNG PLTE length');
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatChunks.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend) throw new Error('PNG is missing IHDR or IEND chunk');
  if (interlace !== 0) throw new Error('Interlaced PNG is not supported');
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth} (only 8-bit is supported)`);

  const channelMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelMap[colorType];
  if (!channels) throw new Error(`Unsupported PNG color type: ${colorType}`);
  if (colorType === 3 && !palette) throw new Error('Indexed PNG is missing PLTE chunk');
  if (idatChunks.length === 0) throw new Error('PNG has no IDAT chunk');

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expectedRawLength = height * (stride + 1);
  if (raw.length < expectedRawLength) {
    throw new Error(`PNG pixel data is truncated: expected ${expectedRawLength} bytes, got ${raw.length}`);
  }

  const data = new Uint8Array(width * height * channels);
  let previousRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * (stride + 1);
    const filterType = raw[rowOffset];
    const source = raw.subarray(rowOffset + 1, rowOffset + 1 + stride);
    const row = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = previousRow[x];
      const upperLeft = x >= channels ? previousRow[x - channels] : 0;
      let value = source[x];
      if (filterType === 1) value = (value + left) & 0xff;
      else if (filterType === 2) value = (value + up) & 0xff;
      else if (filterType === 3) value = (value + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) value = (value + paethPredictor(left, up, upperLeft)) & 0xff;
      else if (filterType !== 0) throw new Error(`Unsupported PNG filter type: ${filterType}`);
      row[x] = value;
    }
    data.set(row, y * stride);
    previousRow = row;
  }

  const pixelCount = width * height;
  const rgb = new Uint8Array(pixelCount * 3);
  let alpha = null;

  if (colorType === 0) {
    for (let i = 0; i < pixelCount; i++) {
      const gray = data[i];
      rgb[i * 3] = gray;
      rgb[i * 3 + 1] = gray;
      rgb[i * 3 + 2] = gray;
    }
  } else if (colorType === 2) {
    rgb.set(data);
  } else if (colorType === 3) {
    alpha = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const index = data[i];
      if (index * 3 + 2 >= palette.length) throw new Error(`PNG palette index out of range: ${index}`);
      rgb[i * 3] = palette[index * 3];
      rgb[i * 3 + 1] = palette[index * 3 + 1];
      rgb[i * 3 + 2] = palette[index * 3 + 2];
      alpha[i] = transparency && index < transparency.length ? transparency[index] : 255;
    }
  } else if (colorType === 4) {
    alpha = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const gray = data[i * 2];
      rgb[i * 3] = gray;
      rgb[i * 3 + 1] = gray;
      rgb[i * 3 + 2] = gray;
      alpha[i] = data[i * 2 + 1];
    }
  } else if (colorType === 6) {
    alpha = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      rgb[i * 3] = data[i * 4];
      rgb[i * 3 + 1] = data[i * 4 + 1];
      rgb[i * 3 + 2] = data[i * 4 + 2];
      alpha[i] = data[i * 4 + 3];
    }
  }

  return { width, height, channels, colorType, data, rgb, alpha };
}

export function writePng(filePath, width, height, rgbBuffer) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('PNG width and height must be positive integers');
  }
  const expectedLength = width * height * 3;
  if (!rgbBuffer || rgbBuffer.length < expectedLength) {
    throw new Error(`RGB buffer too small: expected ${expectedLength} bytes`);
  }

  const rgb = Buffer.from(rgbBuffer.buffer, rgbBuffer.byteOffset, expectedLength);
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowOffset = y * (stride + 1);
    raw[rowOffset] = 0;
    rgb.copy(raw, rowOffset + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const png = Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);

  const directory = path.dirname(filePath);
  if (directory && directory !== '.') fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(filePath, png);
  return { filePath, width, height, bytes: png.length };
}

function ensurePng(input) {
  return typeof input === 'string' ? readPng(input) : input;
}

export function rgbToHex(r, g, b) {
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function rgbKey(r, g, b) {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

function unpackRgb(key) {
  return [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff];
}

export function parseRgbTuple(value) {
  let parts;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      return [parseInt(trimmed.slice(1, 3), 16), parseInt(trimmed.slice(3, 5), 16), parseInt(trimmed.slice(5, 7), 16)];
    }
    parts = trimmed.split(',').map((part) => Number(part.trim()));
  } else if (Array.isArray(value)) {
    parts = value.map(Number);
  } else {
    throw new Error(`Invalid RGB value: ${String(value)}`);
  }
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new Error(`RGB must be three integers in 0..255: ${String(value)}`);
  }
  return parts;
}

const BASIC_ACI_COLORS = [
  { index: 0, name: 'black', rgb: [0, 0, 0] },
  { index: 1, name: 'red', rgb: [255, 0, 0] },
  { index: 2, name: 'yellow', rgb: [255, 255, 0] },
  { index: 3, name: 'green', rgb: [0, 255, 0] },
  { index: 4, name: 'cyan', rgb: [0, 255, 255] },
  { index: 5, name: 'blue', rgb: [0, 0, 255] },
  { index: 6, name: 'magenta', rgb: [255, 0, 255] },
  { index: 7, name: 'white', rgb: [255, 255, 255] },
  { index: 8, name: 'gray', rgb: [128, 128, 128] },
  { index: 9, name: 'light-gray', rgb: [192, 192, 192] },
];

export function nearestAci(r, g, b) {
  let best = BASIC_ACI_COLORS[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const color of BASIC_ACI_COLORS) {
    const dr = r - color.rgb[0];
    const dg = g - color.rgb[1];
    const db = b - color.rgb[2];
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      best = color;
      bestDistance = distance;
    }
  }
  return {
    index: best.index,
    name: best.name,
    rgb: best.rgb,
    distance: Number(Math.sqrt(bestDistance).toFixed(2)),
  };
}

function histogramMap(png) {
  const counts = new Map();
  const total = png.width * png.height;
  for (let i = 0; i < total; i++) {
    const offset = i * 3;
    const key = rgbKey(png.rgb[offset], png.rgb[offset + 1], png.rgb[offset + 2]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { counts, total };
}

export function colorHistogram(input, options = {}) {
  const png = ensurePng(input);
  const top = options.top ?? 20;
  if (!Number.isInteger(top) || top < 1) throw new Error('top must be a positive integer');
  const { counts, total } = histogramMap(png);
  const entries = [...counts.entries()]
    .map(([key, count]) => {
      const [r, g, b] = unpackRgb(key);
      const aci = nearestAci(r, g, b);
      return {
        rgb: [r, g, b],
        hex: rgbToHex(r, g, b),
        count,
        ratio: Number((count / total).toFixed(6)),
        aci: aci.index,
        aciName: aci.name,
      };
    })
    .sort((a, b) => b.count - a.count || a.rgb[0] - b.rgb[0] || a.rgb[1] - b.rgb[1] || a.rgb[2] - b.rgb[2]);

  return {
    width: png.width,
    height: png.height,
    totalPixels: total,
    distinctColors: entries.length,
    top,
    colors: entries.slice(0, top),
  };
}

function colorMatches(r, g, b, target, tol, metric) {
  const dr = r - target[0];
  const dg = g - target[1];
  const db = b - target[2];
  if (tol === 0) return dr === 0 && dg === 0 && db === 0;
  if (metric === 'manhattan') return Math.abs(dr) + Math.abs(dg) + Math.abs(db) <= tol;
  return dr * dr + dg * dg + db * db <= tol * tol;
}

function mergeAxisSegments(rawSegments, mergeGap) {
  const clusters = [];
  const sorted = [...rawSegments].sort((a, b) => a.start - b.start || a.pos - b.pos || a.end - b.end);
  for (const segment of sorted) {
    let target = null;
    let bestPerpendicular = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      if (Math.max(cluster.maxPos, segment.pos) - Math.min(cluster.minPos, segment.pos) > 2) continue;
      const gap = Math.max(segment.start - cluster.end - 1, cluster.start - segment.end - 1);
      if (gap > mergeGap) continue;
      const perpendicular = Math.abs(cluster.pos - segment.pos);
      if (perpendicular < bestPerpendicular) {
        target = cluster;
        bestPerpendicular = perpendicular;
      }
    }
    if (target) {
      target.minPos = Math.min(target.minPos, segment.pos);
      target.maxPos = Math.max(target.maxPos, segment.pos);
      target.pos = Math.round((target.minPos + target.maxPos) / 2);
      target.start = Math.min(target.start, segment.start);
      target.end = Math.max(target.end, segment.end);
    } else {
      clusters.push({
        pos: segment.pos,
        minPos: segment.pos,
        maxPos: segment.pos,
        start: segment.start,
        end: segment.end,
      });
    }
  }
  return clusters.map((cluster) => ({
    pos: cluster.pos,
    start: cluster.start,
    end: cluster.end,
    length: cluster.end - cluster.start + 1,
    thickness: cluster.maxPos - cluster.minPos + 1,
  }));
}

export function extractSegments(input, options = {}) {
  const png = ensurePng(input);
  const target = parseRgbTuple(options.rgb ?? [0, 0, 0]);
  const tol = options.tol ?? 0;
  const minLen = options.minLen ?? 20;
  const mergeGap = options.mergeGap ?? 60;
  const metric = options.metric ?? 'euclidean';
  if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0) throw new Error('tol must be a non-negative number');
  if (!Number.isInteger(minLen) || minLen < 1) throw new Error('minLen must be a positive integer');
  if (!Number.isInteger(mergeGap) || mergeGap < 0) throw new Error('mergeGap must be a non-negative integer');
  if (metric !== 'euclidean' && metric !== 'manhattan') throw new Error('metric must be euclidean or manhattan');

  const { width, height, rgb } = png;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    const offset = i * 3;
    if (colorMatches(rgb[offset], rgb[offset + 1], rgb[offset + 2], target, tol, metric)) mask[i] = 1;
  }

  const horizontalRaw = [];
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const hit = x < width && mask[y * width + x] === 1;
      if (hit && start < 0) start = x;
      else if (!hit && start >= 0) {
        const length = x - start;
        if (length >= minLen) horizontalRaw.push({ pos: y, start, end: x - 1 });
        start = -1;
      }
    }
  }

  const verticalRaw = [];
  for (let x = 0; x < width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const hit = y < height && mask[y * width + x] === 1;
      if (hit && start < 0) start = y;
      else if (!hit && start >= 0) {
        const length = y - start;
        if (length >= minLen) verticalRaw.push({ pos: x, start, end: y - 1 });
        start = -1;
      }
    }
  }

  const horizontal = mergeAxisSegments(horizontalRaw, mergeGap)
    .sort((a, b) => a.pos - b.pos || a.start - b.start)
    .map((segment) => ({
      y: segment.pos,
      x0: segment.start,
      x1: segment.end,
      length: segment.length,
      thickness: segment.thickness,
    }));

  const vertical = mergeAxisSegments(verticalRaw, mergeGap)
    .sort((a, b) => a.pos - b.pos || a.start - b.start)
    .map((segment) => ({
      x: segment.pos,
      y0: segment.start,
      y1: segment.end,
      length: segment.length,
      thickness: segment.thickness,
    }));

  return {
    width,
    height,
    target: { rgb: target, hex: rgbToHex(...target), aci: nearestAci(...target).index },
    tol,
    metric,
    minLen,
    mergeGap,
    horizontal,
    vertical,
  };
}

function mostCommonRgb(png) {
  const { counts } = histogramMap(png);
  let bestKey = 0;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return unpackRgb(bestKey);
}

function pixelAt(png, x, y) {
  const offset = (y * png.width + x) * 3;
  return [png.rgb[offset], png.rgb[offset + 1], png.rgb[offset + 2]];
}

function sameRgb(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function finalizeRun(run) {
  const aci = nearestAci(...run.rgb);
  return {
    from: run.from,
    to: run.to,
    length: run.to - run.from + 1,
    rgb: run.rgb,
    hex: rgbToHex(...run.rgb),
    aci: aci.index,
  };
}

export function probeImage(input, specs, options = {}) {
  const png = ensurePng(input);
  const background = options.bg !== undefined ? parseRgbTuple(options.bg) : mostCommonRgb(png);
  const { width, height } = png;
  const probes = [];

  for (const spec of specs) {
    if (spec.kind === 'col') {
      const { x, y0, y1 } = spec;
      if (![x, y0, y1].every(Number.isInteger) || x < 0 || x >= width || y0 < 0 || y1 < y0 || y1 >= height) {
        throw new Error(`Invalid column probe x:y0:y1 = ${x}:${y0}:${y1} for ${width}x${height} image`);
      }
      const runs = [];
      let current = null;
      for (let y = y0; y <= y1; y++) {
        const rgb = pixelAt(png, x, y);
        if (sameRgb(rgb, background)) {
          if (current) {
            runs.push(current);
            current = null;
          }
        } else if (current && sameRgb(current.rgb, rgb)) {
          current.to = y;
        } else {
          if (current) runs.push(current);
          current = { from: y, to: y, rgb };
        }
      }
      if (current) runs.push(current);
      probes.push({ kind: 'col', x, y0, y1, runs: runs.map(finalizeRun) });
    } else if (spec.kind === 'row') {
      const { y, x0, x1 } = spec;
      if (![y, x0, x1].every(Number.isInteger) || y < 0 || y >= height || x0 < 0 || x1 < x0 || x1 >= width) {
        throw new Error(`Invalid row probe y:x0:x1 = ${y}:${x0}:${x1} for ${width}x${height} image`);
      }
      const runs = [];
      let current = null;
      for (let x = x0; x <= x1; x++) {
        const rgb = pixelAt(png, x, y);
        if (sameRgb(rgb, background)) {
          if (current) {
            runs.push(current);
            current = null;
          }
        } else if (current && sameRgb(current.rgb, rgb)) {
          current.to = x;
        } else {
          if (current) runs.push(current);
          current = { from: x, to: x, rgb };
        }
      }
      if (current) runs.push(current);
      probes.push({ kind: 'row', y, x0, x1, runs: runs.map(finalizeRun) });
    } else {
      throw new Error(`Unknown probe kind: ${String(spec.kind)}`);
    }
  }

  return {
    width,
    height,
    background,
    backgroundHex: rgbToHex(...background),
    probes,
  };
}

function normalizeBbox(value, png) {
  let parts;
  if (typeof value === 'string') {
    parts = value.split(',').map((part) => Number(part.trim()));
  } else if (Array.isArray(value)) {
    parts = value.map(Number);
  } else {
    throw new Error(`Invalid bbox: ${String(value)}`);
  }
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    throw new Error(`bbox must be x0,y0,x1,y1 integers: ${String(value)}`);
  }
  const [x0, y0, x1, y1] = parts;
  if (x0 < 0 || y0 < 0 || x1 > png.width || y1 > png.height || x1 <= x0 || y1 <= y0) {
    throw new Error(`bbox out of bounds or empty: ${x0},${y0},${x1},${y1} for ${png.width}x${png.height} image`);
  }
  return { x0, y0, x1, y1 };
}

const PIXEL_SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@#$%&*+=~^<>?/';

export function renderPixmap(input, options = {}) {
  const png = ensurePng(input);
  const bbox = normalizeBbox(options.bbox, png);
  const background = parseRgbTuple(options.bg ?? [0, 0, 0]);
  const width = bbox.x1 - bbox.x0;
  const height = bbox.y1 - bbox.y0;
  if (width > 160 || height > 120) {
    throw new Error(`bbox 区域 ${width}x${height} 超过字符像素图硬上限 160x120，请缩小 bbox 后重试`);
  }

  const counts = new Map();
  for (let y = bbox.y0; y < bbox.y1; y++) {
    for (let x = bbox.x0; x < bbox.x1; x++) {
      const [r, g, b] = pixelAt(png, x, y);
      const key = rgbKey(r, g, b);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const backgroundKey = rgbKey(...background);
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const charByKey = new Map();
  const legend = [];
  let symbolIndex = 0;
  for (const [key, count] of entries) {
    const rgb = unpackRgb(key);
    const isBackground = key === backgroundKey;
    const char = isBackground ? '.' : (PIXEL_SYMBOLS[symbolIndex++] ?? '?');
    charByKey.set(key, char);
    const aci = nearestAci(...rgb);
    legend.push({
      char,
      role: isBackground ? 'background' : 'foreground',
      rgb,
      hex: rgbToHex(...rgb),
      count,
      aci: aci.index,
      aciName: aci.name,
    });
  }

  const yDigits = Math.max(3, String(bbox.y1 - 1).length);
  const prefixWidth = yDigits + 1;
  const rulerWidth = prefixWidth + width;
  const coordLine = new Array(rulerWidth).fill(' ');
  const tickLine = new Array(rulerWidth).fill(' ');

  const tickCoords = [bbox.x0];
  const step = 10;
  for (let coord = Math.ceil((bbox.x0 + 1) / step) * step; coord < bbox.x1; coord += step) {
    if (coord - tickCoords[tickCoords.length - 1] >= String(coord).length + 2) tickCoords.push(coord);
  }
  let nextFree = -1;
  for (const coord of tickCoords) {
    const position = prefixWidth + (coord - bbox.x0);
    const label = String(coord);
    if (position < nextFree || position + label.length > rulerWidth) continue;
    for (let i = 0; i < label.length; i++) coordLine[position + i] = label[i];
    nextFree = position + label.length + 1;
  }
  for (let coord = Math.ceil(bbox.x0 / step) * step; coord < bbox.x1; coord += step) {
    tickLine[prefixWidth + (coord - bbox.x0)] = '+';
  }

  const rows = [];
  const rawRows = [];
  for (let y = bbox.y0; y < bbox.y1; y++) {
    let raw = '';
    for (let x = bbox.x0; x < bbox.x1; x++) {
      const [r, g, b] = pixelAt(png, x, y);
      raw += charByKey.get(rgbKey(r, g, b)) ?? '?';
    }
    rawRows.push(raw);
    rows.push(`${String(y).padStart(yDigits, ' ')} ${raw}`);
  }

  return {
    bbox,
    width,
    height,
    background,
    legend,
    rulerX: [coordLine.join('').replace(/\s+$/, ''), tickLine.join('').replace(/\s+$/, '')],
    rows,
    map: rawRows.join('\n'),
  };
}

export function cropImage(input, options = {}) {
  const png = ensurePng(input);
  const bbox = normalizeBbox(options.bbox, png);
  const scale = options.scale ?? 4;
  const whiteBg = Boolean(options.whiteBg);
  if (!Number.isInteger(scale) || scale < 1) {
    throw new Error('scale must be a positive integer');
  }

  const cropWidth = bbox.x1 - bbox.x0;
  const cropHeight = bbox.y1 - bbox.y0;
  const outWidth = cropWidth * scale;
  const outHeight = cropHeight * scale;
  const outRgb = new Uint8Array(outWidth * outHeight * 3);

  for (let cy = bbox.y0; cy < bbox.y1; cy++) {
    for (let cx = bbox.x0; cx < bbox.x1; cx++) {
      let [r, g, b] = pixelAt(png, cx, cy);
      if (whiteBg && r <= 24 && g <= 24 && b <= 24) {
        r = 255;
        g = 255;
        b = 255;
      }
      const baseX = (cx - bbox.x0) * scale;
      const baseY = (cy - bbox.y0) * scale;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const offset = ((baseY + dy) * outWidth + baseX + dx) * 3;
          outRgb[offset] = r;
          outRgb[offset + 1] = g;
          outRgb[offset + 2] = b;
        }
      }
    }
  }

  let bytes = null;
  if (options.out) {
    bytes = writePng(options.out, outWidth, outHeight, outRgb).bytes;
  }

  return {
    out: options.out ?? null,
    bbox,
    scale,
    whiteBg,
    width: outWidth,
    height: outHeight,
    bytes,
  };
}

function parseIntegerOption(value, name, { min = Number.NEGATIVE_INFINITY } = {}) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`--${name} must be an integer >= ${min}: ${String(value)}`);
  }
  return parsed;
}

function parseNumberOption(value, name, { min = Number.NEGATIVE_INFINITY } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`--${name} must be a number >= ${min}: ${String(value)}`);
  }
  return parsed;
}

function parseProbeSpec(kind, value) {
  const specs = [];
  for (const part of String(value).split(',')) {
    const tokens = part.split(':').map((token) => Number(token.trim()));
    if (tokens.length !== 3 || tokens.some((token) => !Number.isInteger(token) || token < 0)) {
      throw new Error(`Invalid --${kind} probe "${part}"; expected three non-negative integers`);
    }
    if (kind === 'col') specs.push({ kind: 'col', x: tokens[0], y0: tokens[1], y1: tokens[2] });
    else specs.push({ kind: 'row', y: tokens[0], x0: tokens[1], x1: tokens[2] });
  }
  return specs;
}

function parseCliArgs(argv) {
  const options = { _: [], probes: [] };
  const known = new Set(['top', 'rgb', 'tol', 'metric', 'min-len', 'merge-gap', 'bg', 'bbox', 'out', 'scale', 'col', 'row']);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      options._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === 'white-bg') {
      options.whiteBg = true;
      continue;
    }
    if (!known.has(key)) throw new Error(`Unknown option: --${key}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for --${key}`);
    if (key === 'col' || key === 'row') {
      options.probes.push(...parseProbeSpec(key, value));
    } else {
      options[key] = value;
    }
  }
  return options;
}

export function runCli(argv) {
  const options = parseCliArgs(argv);
  const command = options._[0];
  const pngPath = options._[1];
  if (!command) throw new Error('Usage: cad-pixel-probe.mjs <colors|segments|probe|pixmap|crop> <png> [options]');
  if (!pngPath) throw new Error(`Missing PNG path for command "${command}"`);
  const png = readPng(pngPath);

  if (command === 'colors') {
    const top = options.top !== undefined ? parseIntegerOption(options.top, 'top', { min: 1 }) : 20;
    return colorHistogram(png, { top });
  }

  if (command === 'segments') {
    if (!options.rgb) throw new Error('segments requires --rgb r,g,b');
    return extractSegments(png, {
      rgb: options.rgb,
      tol: options.tol !== undefined ? parseNumberOption(options.tol, 'tol', { min: 0 }) : 0,
      metric: options.metric ?? 'euclidean',
      minLen: options['min-len'] !== undefined ? parseIntegerOption(options['min-len'], 'min-len', { min: 1 }) : 20,
      mergeGap: options['merge-gap'] !== undefined ? parseIntegerOption(options['merge-gap'], 'merge-gap', { min: 0 }) : 60,
    });
  }

  if (command === 'probe') {
    if (options.probes.length === 0) throw new Error('probe requires at least one --col x:y0:y1 or --row y:x0:x1');
    return probeImage(png, options.probes, {
      bg: options.bg !== undefined ? options.bg : undefined,
    });
  }

  if (command === 'pixmap') {
    if (!options.bbox) throw new Error('pixmap requires --bbox x0,y0,x1,y1');
    return renderPixmap(png, {
      bbox: options.bbox,
      bg: options.bg !== undefined ? options.bg : [0, 0, 0],
    });
  }

  if (command === 'crop') {
    if (!options.bbox) throw new Error('crop requires --bbox x0,y0,x1,y1');
    if (!options.out) throw new Error('crop requires --out <dst.png>');
    return cropImage(png, {
      bbox: options.bbox,
      out: options.out,
      scale: options.scale !== undefined ? parseIntegerOption(options.scale, 'scale', { min: 1 }) : 4,
      whiteBg: Boolean(options.whiteBg),
    });
  }

  throw new Error(`Unknown command: ${command}`);
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const current = path.resolve(fileURLToPath(import.meta.url));
  const invoked = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? current.toLowerCase() === invoked.toLowerCase() : current === invoked;
}

if (isDirectRun()) {
  try {
    const result = runCli(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    process.exitCode = 1;
  }
}