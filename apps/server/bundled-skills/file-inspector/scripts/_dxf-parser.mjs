import { isUtf8 } from 'node:buffer';

const DEG2RAD = Math.PI / 180;

const UNIT_NAMES = {
  0: 'unitless',
  1: 'inches',
  2: 'feet',
  3: 'miles',
  4: 'millimeters',
  5: 'centimeters',
  6: 'meters',
  7: 'kilometers',
  8: 'microinches',
  9: 'mils',
  10: 'yards',
  11: 'angstroms',
  12: 'nanometers',
  13: 'microns',
  14: 'decimeters',
  15: 'decameters',
  16: 'hectometers',
  17: 'gigameters',
  18: 'astronomical-units',
  19: 'light-years',
  20: 'parsecs',
};

const GEOMETRY_TYPES = new Set(['LINE', 'LWPOLYLINE', 'POLYLINE', 'CIRCLE', 'ARC']);
const TEXT_TYPES = new Set(['TEXT', 'MTEXT']);
const NON_ENTITY_MARKERS = new Set(['SEQEND', 'VERTEX', 'BLOCK', 'ENDBLK', 'ENDSEC', 'TABLE', 'ENDTAB']);

/**
 * Clean AutoCAD TEXT/MTEXT control codes into readable plain text.
 * Handles paragraph breaks, non-breaking spaces, formatting switches,
 * stacked fractions, group braces, %%d/%%p/%%c symbols, and \U+XXXX escapes.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanCadText(raw) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw).replace(/\r\n?/g, '\n');

  text = text.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, hex) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );

  text = text.replace(/\\S([^;]*);/g, (_, value) => value.replace(/\^/g, '/'));

  text = text.replace(/\\[PN]/g, '\n');
  text = text.replace(/\\~/g, ' ');

  const placeholderL = '\u0000L';
  const placeholderR = '\u0000R';
  text = text.replace(/\\\{/g, placeholderL).replace(/\\\}/g, placeholderR);

  text = text.replace(/\\[fFHCTQWhwAaCcPp][^;\\]*;/g, '');
  text = text.replace(/\\[LlOoKk]/g, '');

  text = text
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/%%[cC]/g, '∅')
    .replace(/%%%/g, '%')
    .replace(/%%[uUoOkK]/g, '');

  text = text.replace(/[{}]/g, '');
  text = text.replaceAll(placeholderL, '{').replaceAll(placeholderR, '}');
  text = text.replace(/\\\\/g, '\\');

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Decode DXF bytes with UTF-8 / BOM detection and GB18030 fallback.
 *
 * @param {Buffer | Uint8Array | string} buffer
 * @returns {string}
 */
export function decodeDxfBuffer(buffer) {
  if (typeof buffer === 'string') return buffer;
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes.length === 0) return '';

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  if (!isUtf8(bytes)) {
    return new TextDecoder('gb18030').decode(bytes);
  }

  let text = new TextDecoder('utf-8').decode(bytes);
  if (text.includes('\uFFFD')) {
    const codepageMatch = /\$DWGCODEPAGE\s*\n\s*3\s*\n\s*([^\n]+)/i.exec(text);
    if (codepageMatch && /ANSI_936/i.test(codepageMatch[1])) {
      text = new TextDecoder('gb18030').decode(bytes);
    }
  }
  return text;
}

function tokenizeDxf(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const pairs = [];
  let i = 0;
  while (i < lines.length) {
    const codeRaw = lines[i].trim();
    if (codeRaw === '') {
      i += 1;
      continue;
    }
    const code = Number(codeRaw);
    if (!Number.isInteger(code)) {
      i += 1;
      continue;
    }
    if (i + 1 >= lines.length) break;
    pairs.push([code, lines[i + 1]]);
    i += 2;
  }
  return pairs;
}

function splitSections(pairs) {
  const sections = new Map();
  let i = 0;
  while (i < pairs.length) {
    const [code, value] = pairs[i];
    if (code === 0 && String(value).trim().toUpperCase() === 'SECTION') {
      let name = null;
      if (i + 1 < pairs.length && pairs[i + 1][0] === 2) {
        name = String(pairs[i + 1][1]).trim().toUpperCase();
        i += 2;
      } else {
        i += 1;
      }
      const start = i;
      while (i < pairs.length && !(pairs[i][0] === 0 && String(pairs[i][1]).trim().toUpperCase() === 'ENDSEC')) {
        i += 1;
      }
      const body = pairs.slice(start, i);
      if (name && !sections.has(name)) sections.set(name, body);
      if (i < pairs.length) i += 1;
    } else {
      i += 1;
    }
  }
  return sections;
}

function asNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function firstNumber(rec, code) {
  for (const [c, v] of rec) {
    if (c === code) return asNumber(v);
  }
  return undefined;
}

function firstString(rec, code) {
  for (const [c, v] of rec) {
    if (c === code) return String(v);
  }
  return undefined;
}

function parseHeader(pairs) {
  const header = {
    acadVersion: null,
    units: null,
    insunits: null,
    extmin: null,
    extmax: null,
    codepage: null,
  };
  let current = null;
  const extmin = {};
  const extmax = {};

  for (const [code, rawValue] of pairs) {
    const value = String(rawValue).trim();
    if (code === 9) {
      current = value.toUpperCase();
      continue;
    }
    if (!current) continue;

    if (current === '$ACADVER' && code === 1) header.acadVersion = value;
    else if (current === '$INSUNITS' && code === 70) {
      const units = asNumber(value);
      if (units !== undefined) header.insunits = units;
    } else if (current === '$DWGCODEPAGE' && code === 3) header.codepage = value;
    else if (current === '$EXTMIN') {
      if (code === 10) extmin.x = asNumber(value);
      else if (code === 20) extmin.y = asNumber(value);
      else if (code === 30) extmin.z = asNumber(value);
    } else if (current === '$EXTMAX') {
      if (code === 10) extmax.x = asNumber(value);
      else if (code === 20) extmax.y = asNumber(value);
      else if (code === 30) extmax.z = asNumber(value);
    }
  }

  if (extmin.x !== undefined && extmin.y !== undefined) {
    header.extmin = { x: extmin.x, y: extmin.y, z: extmin.z ?? 0 };
  }
  if (extmax.x !== undefined && extmax.y !== undefined) {
    header.extmax = { x: extmax.x, y: extmax.y, z: extmax.z ?? 0 };
  }
  if (header.insunits !== null) header.units = UNIT_NAMES[header.insunits] ?? null;
  return header;
}

function parseLayers(pairs) {
  const layers = [];
  let inLayerTable = false;
  let i = 0;

  while (i < pairs.length) {
    const [code, rawValue] = pairs[i];
    const value = String(rawValue).trim();
    if (code === 0 && value.toUpperCase() === 'TABLE') {
      const tableName = i + 1 < pairs.length && pairs[i + 1][0] === 2
        ? String(pairs[i + 1][1]).trim().toUpperCase()
        : '';
      inLayerTable = tableName === 'LAYER';
      i += 1;
      continue;
    }
    if (code === 0 && value.toUpperCase() === 'ENDTAB') {
      inLayerTable = false;
      i += 1;
      continue;
    }
    if (inLayerTable && code === 0 && value.toUpperCase() === 'LAYER') {
      let j = i + 1;
      while (j < pairs.length && pairs[j][0] !== 0) j += 1;
      const rec = pairs.slice(i + 1, j);
      const name = (firstString(rec, 2) ?? '').trim() || '0';
      const colorRaw = firstNumber(rec, 62) ?? 7;
      const flags = firstNumber(rec, 70) ?? 0;
      const aci = Math.abs(Math.trunc(colorRaw)) || 7;
      const layer = {
        name,
        color: aci,
        aci,
        off: colorRaw < 0,
        frozen: (flags & 1) !== 0,
        locked: (flags & 4) !== 0,
      };
      const trueColor = firstNumber(rec, 420);
      if (trueColor !== undefined) layer.trueColor = trueColor;
      layers.push(layer);
      i = j;
      continue;
    }
    i += 1;
  }
  return layers;
}

function parseBlocks(pairs) {
  const blocks = [];
  let current = null;
  let i = 0;

  while (i < pairs.length) {
    const [code, rawValue] = pairs[i];
    const value = String(rawValue).trim();
    if (code === 0) {
      const type = value.toUpperCase();
      if (type === 'BLOCK') {
        current = { name: '', entityCount: 0, seenEntity: false };
      } else if (type === 'ENDBLK') {
        if (current) {
          blocks.push({ name: current.name || 'unnamed', entityCount: current.entityCount });
          current = null;
        }
      } else if (current) {
        current.seenEntity = true;
        current.entityCount += 1;
      }
      i += 1;
      continue;
    }
    if (current && !current.seenEntity && !current.name && code === 2) {
      current.name = value;
    }
    i += 1;
  }
  if (current) blocks.push({ name: current.name || 'unnamed', entityCount: current.entityCount });
  return blocks;
}

function collectEntityAt(pairs, idx, end) {
  const type = String(pairs[idx][1]).trim().toUpperCase();
  let j = idx + 1;
  while (j < end && pairs[j][0] !== 0) j += 1;
  return { type, rec: pairs.slice(idx + 1, j), next: j };
}

function parseLwPolylineVertices(rec) {
  const vertices = [];
  let pendingX;
  let last = null;
  for (const [code, rawValue] of rec) {
    if (code === 10) {
      pendingX = asNumber(rawValue);
      last = null;
    } else if (code === 20) {
      const y = asNumber(rawValue);
      if (pendingX !== undefined && y !== undefined) {
        last = { x: pendingX, y, bulge: 0 };
        vertices.push(last);
      }
      pendingX = undefined;
    } else if (code === 42 && last) {
      const bulge = asNumber(rawValue);
      if (bulge !== undefined) last.bulge = bulge;
    }
  }
  return vertices;
}

function formatMeasurement(value) {
  if (!Number.isFinite(value)) return '';
  return String(Math.round(value * 10000) / 10000);
}

function parseDimensionText(rawText, measurement) {
  const raw = rawText === undefined ? '' : String(rawText);
  if (raw.trim() && raw.trim() !== '<>') return cleanCadText(raw);
  if (measurement !== undefined) return formatMeasurement(measurement);
  return '';
}

function parseHatchEdge(rec, start, n) {
  let i = start;
  if (i >= n || rec[i][0] !== 72) return { edge: null, next: i };
  const kind = asNumber(rec[i][1]) ?? 1;
  i += 1;
  const numbers = () => {
    const bucket = {};
    while (i < n) {
      const [code, raw] = rec[i];
      if (code !== 10 && code !== 20 && code !== 11 && code !== 21 && code !== 40 && code !== 50 && code !== 51 && code !== 73) break;
      bucket[code] = asNumber(raw);
      i += 1;
    }
    return bucket;
  };

  if (kind === 1) {
    const v = numbers();
    if ([v[10], v[20], v[11], v[21]].some((value) => value === undefined)) return { edge: null, next: i };
    return {
      edge: { type: 'line', start: { x: v[10], y: v[20] }, end: { x: v[11], y: v[21] } },
      next: i,
    };
  }
  if (kind === 2) {
    const v = numbers();
    if ([v[10], v[20], v[40]].some((value) => value === undefined)) return { edge: null, next: i };
    return {
      edge: {
        type: 'arc',
        center: { x: v[10], y: v[20] },
        radius: v[40],
        startAngle: v[50] ?? 0,
        endAngle: v[51] ?? 360,
        ccw: v[73] === undefined ? true : v[73] !== 0,
        angleUnit: 'deg',
      },
      next: i,
    };
  }
  if (kind === 3) {
    const v = numbers();
    if ([v[10], v[20], v[11], v[21]].some((value) => value === undefined)) return { edge: null, next: i };
    return {
      edge: {
        type: 'ellipse',
        center: { x: v[10], y: v[20] },
        majorAxisEndPoint: { x: v[11], y: v[21] },
        ratio: v[40] ?? 1,
        startAngle: v[50] ?? 0,
        endAngle: v[51] ?? 0,
        ccw: v[73] === undefined ? true : v[73] !== 0,
        angleUnit: 'deg',
      },
      next: i,
    };
  }
  if (kind === 4) {
    const controlPoints = [];
    const fitPoints = [];
    let pendingX;
    let target = null;
    while (i < n) {
      const [code, raw] = rec[i];
      if (code === 10) { pendingX = asNumber(raw); target = controlPoints; i += 1; continue; }
      if (code === 11) { pendingX = asNumber(raw); target = fitPoints; i += 1; continue; }
      if (code === 20 || code === 21) {
        const y = asNumber(raw);
        if (target && pendingX !== undefined && y !== undefined) target.push({ x: pendingX, y });
        pendingX = undefined;
        i += 1;
        continue;
      }
      if (code === 40 || code === 73 || code === 74 || code === 94 || code === 95 || code === 96 || code === 97) {
        i += 1;
        continue;
      }
      break;
    }
    const points = controlPoints.length >= 2 ? controlPoints : fitPoints;
    if (points.length < 2) return { edge: null, next: i };
    return { edge: { type: 'spline', controlPoints: points, fitPoints }, next: i };
  }
  return { edge: null, next: i };
}

/**
 * Parse the boundary paths of a DXF HATCH entity (polyline paths with bulge
 * and line / arc / ellipse / spline edge paths). Output is shaped so that
 * `extractHatchLoops` in `_cad-geometry.mjs` can consume it directly.
 */
function parseHatchRecord(rec, layer, space) {
  const boundaryPaths = [];
  const n = rec.length;
  let i = 0;
  while (i < n && rec[i][0] !== 91) i += 1;
  if (i >= n) return { type: 'HATCH', layer, space, solid: firstNumber(rec, 70) === 1, boundaryPaths };
  const pathCount = asNumber(rec[i][1]) ?? 0;
  i += 1;
  for (let p = 0; p < pathCount && i < n; p += 1) {
    while (i < n && rec[i][0] !== 92) i += 1;
    if (i >= n) break;
    const flags = asNumber(rec[i][1]) ?? 0;
    i += 1;
    if ((flags & 2) !== 0) {
      let hasBulge = 0;
      let closed = 1;
      let count = 0;
      while (i < n && (rec[i][0] === 72 || rec[i][0] === 73 || rec[i][0] === 93)) {
        const value = asNumber(rec[i][1]) ?? 0;
        if (rec[i][0] === 72) hasBulge = value;
        else if (rec[i][0] === 73) closed = value;
        else count = value;
        i += 1;
      }
      const vertices = [];
      let pendingX;
      let last = null;
      while (i < n && vertices.length < count) {
        const [code, raw] = rec[i];
        if (code === 10) { pendingX = asNumber(raw); last = null; i += 1; continue; }
        if (code === 20) {
          const y = asNumber(raw);
          if (pendingX !== undefined && y !== undefined) {
            last = { x: pendingX, y, bulge: 0 };
            vertices.push(last);
          }
          pendingX = undefined;
          i += 1;
          continue;
        }
        if (code === 42) {
          const bulge = asNumber(raw);
          if (bulge !== undefined && last && hasBulge) last.bulge = bulge;
          i += 1;
          continue;
        }
        break;
      }
      boundaryPaths.push({ vertices, closed: closed !== 0 });
      continue;
    }
    while (i < n && rec[i][0] !== 93) i += 1;
    if (i >= n) break;
    const edgeCount = asNumber(rec[i][1]) ?? 0;
    i += 1;
    const edges = [];
    for (let e = 0; e < edgeCount && i < n; e += 1) {
      const parsed = parseHatchEdge(rec, i, n);
      if (!parsed.edge) break;
      edges.push(parsed.edge);
      i = parsed.next;
    }
    boundaryPaths.push({ edges });
  }
  return { type: 'HATCH', layer, space, solid: firstNumber(rec, 70) === 1, boundaryPaths };
}

function parseLeaderRecord(rec, layer, space) {
  const vertices = [];
  let pendingX;
  for (const [code, rawValue] of rec) {
    if (code === 10) pendingX = asNumber(rawValue);
    else if (code === 20) {
      const y = asNumber(rawValue);
      if (pendingX !== undefined && y !== undefined) vertices.push({ x: pendingX, y });
      pendingX = undefined;
    }
  }
  return {
    type: 'LEADER',
    layer,
    space,
    vertices,
    hasArrowHead: firstNumber(rec, 71) === 1,
    pathType: firstNumber(rec, 72),
  };
}

/**
 * Parse a DXF VIEWPORT entity into the field names expected by
 * `normalizeViewport` (`center` / `width` / `height` / `viewCenter` / `target` /
 * `viewHeight` / `twistAngle` / `number`). Group code 68 (status) is kept as
 * `dxfStatus` only: `normalizeViewport` treats `status === 1` as the overall
 * paper viewport, which is not what DXF 68 means.
 */
function parseViewportRecord(rec, layer) {
  const number = firstNumber(rec, 69);
  const handle = (firstString(rec, 5) ?? '').trim();
  const targetX = firstNumber(rec, 17);
  const targetY = firstNumber(rec, 27);
  const viewport = {
    type: 'VIEWPORT',
    layer,
    space: 'paper',
    id: number ?? (handle || undefined),
    number,
    center: { x: firstNumber(rec, 10) ?? 0, y: firstNumber(rec, 20) ?? 0 },
    width: firstNumber(rec, 40),
    height: firstNumber(rec, 41),
    viewCenter: { x: firstNumber(rec, 12) ?? 0, y: firstNumber(rec, 22) ?? 0 },
    viewHeight: firstNumber(rec, 45),
    twistAngle: firstNumber(rec, 51) ?? 0,
    dxfStatus: firstNumber(rec, 68),
  };
  if (handle) viewport.handle = handle;
  if (targetX !== undefined && targetY !== undefined) viewport.target = { x: targetX, y: targetY };
  return viewport;
}

function parseEntities(pairs) {
  const texts = [];
  const attribs = [];
  const dimensions = [];
  const geometry = [];
  const inserts = [];
  const hatches = [];
  const leaders = [];
  const viewports = [];
  const otherByLayer = {};
  let otherCount = 0;
  let seq = 0;
  let i = 0;
  const end = pairs.length;

  const layerOf = (rec) => (firstString(rec, 8) ?? '0').trim() || '0';
  const colorOf = (rec) => firstNumber(rec, 62);
  // group code 67: 1 = paper space, 0/absent = model space
  const spaceOf = (rec) => (firstNumber(rec, 67) === 1 ? 'paper' : 'model');
  const countOther = (layer) => {
    otherCount += 1;
    otherByLayer[layer] = (otherByLayer[layer] ?? 0) + 1;
  };

  while (i < end) {
    const [code, rawValue] = pairs[i];
    if (code !== 0) {
      i += 1;
      continue;
    }
    const type = String(rawValue).trim().toUpperCase();
    if (type === 'ENDSEC') break;
    if (NON_ENTITY_MARKERS.has(type)) {
      i += 1;
      continue;
    }

    const { rec, next } = collectEntityAt(pairs, i, end);
    i = next;
    const layer = layerOf(rec);
    const color = colorOf(rec);

    if (type === 'TEXT') {
      const x = firstNumber(rec, 10) ?? 0;
      const y = firstNumber(rec, 20) ?? 0;
      const raw = firstString(rec, 1) ?? '';
      texts.push({
        kind: 'text',
        type: 'TEXT',
        layer,
        text: cleanCadText(raw),
        x,
        y,
        height: firstNumber(rec, 40) ?? 0,
        rotation: firstNumber(rec, 50) ?? 0,
        color,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'MTEXT') {
      const chunks3 = rec.filter(([c]) => c === 3).map(([, v]) => String(v));
      const finalChunk = rec.find(([c]) => c === 1)?.[1];
      const raw = chunks3.join('') + (finalChunk === undefined ? '' : String(finalChunk));
      const x = firstNumber(rec, 10) ?? 0;
      const y = firstNumber(rec, 20) ?? 0;
      texts.push({
        kind: 'mtext',
        type: 'MTEXT',
        layer,
        text: cleanCadText(raw),
        x,
        y,
        height: firstNumber(rec, 40) ?? 0,
        rotation: firstNumber(rec, 50) ?? 0,
        width: firstNumber(rec, 41),
        color,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'INSERT') {
      const name = (firstString(rec, 2) ?? '').trim();
      const insert = {
        kind: 'insert',
        type: 'INSERT',
        layer,
        name,
        x: firstNumber(rec, 10) ?? 0,
        y: firstNumber(rec, 20) ?? 0,
        rotation: firstNumber(rec, 50) ?? 0,
        color,
        space: spaceOf(rec),
        seq: seq++,
      };
      inserts.push(insert);

      while (i < end) {
        if (pairs[i][0] !== 0) {
          i += 1;
          continue;
        }
        const nextType = String(pairs[i][1]).trim().toUpperCase();
        if (nextType === 'ATTRIB') {
          const attribEntity = collectEntityAt(pairs, i, end);
          i = attribEntity.next;
          const arec = attribEntity.rec;
          const ax = firstNumber(arec, 10) ?? 0;
          const ay = firstNumber(arec, 20) ?? 0;
          attribs.push({
            kind: 'attrib',
            type: 'ATTRIB',
            layer: (firstString(arec, 8) ?? layer).trim() || layer,
            text: cleanCadText(firstString(arec, 1) ?? ''),
            tag: (firstString(arec, 2) ?? '').trim(),
            x: ax,
            y: ay,
            height: firstNumber(arec, 40) ?? 0,
            rotation: firstNumber(arec, 50) ?? 0,
            color: colorOf(arec),
            block: name,
            space: spaceOf(arec),
            seq: seq++,
          });
          continue;
        }
        if (nextType === 'SEQEND') {
          i = collectEntityAt(pairs, i, end).next;
        }
        break;
      }
      continue;
    }

    if (type === 'ATTRIB') {
      attribs.push({
        kind: 'attrib',
        type: 'ATTRIB',
        layer,
        text: cleanCadText(firstString(rec, 1) ?? ''),
        tag: (firstString(rec, 2) ?? '').trim(),
        x: firstNumber(rec, 10) ?? 0,
        y: firstNumber(rec, 20) ?? 0,
        height: firstNumber(rec, 40) ?? 0,
        rotation: firstNumber(rec, 50) ?? 0,
        color,
        block: null,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'DIMENSION') {
      const rawText = firstString(rec, 1);
      const measurement = firstNumber(rec, 42);
      const x = firstNumber(rec, 11) ?? firstNumber(rec, 10) ?? 0;
      const y = firstNumber(rec, 21) ?? firstNumber(rec, 20) ?? 0;
      const points = [[x, y]];
      for (const [xc, yc] of [[10, 20], [13, 23], [14, 24]]) {
        const px = firstNumber(rec, xc);
        const py = firstNumber(rec, yc);
        if (px !== undefined && py !== undefined) points.push([px, py]);
      }
      const dimBlock = firstString(rec, 2);
      dimensions.push({
        kind: 'dimension',
        type: 'DIMENSION',
        layer,
        text: parseDimensionText(rawText, measurement),
        measurement,
        x,
        y,
        rotation: firstNumber(rec, 50) ?? 0,
        color,
        block: dimBlock ? dimBlock.trim() : null,
        points,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'LINE') {
      const x1 = firstNumber(rec, 10) ?? 0;
      const y1 = firstNumber(rec, 20) ?? 0;
      const x2 = firstNumber(rec, 11) ?? 0;
      const y2 = firstNumber(rec, 21) ?? 0;
      geometry.push({
        type: 'LINE',
        layer,
        color,
        x1,
        y1,
        x2,
        y2,
        points: [[x1, y1], [x2, y2]],
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'LWPOLYLINE') {
      const vertices = parseLwPolylineVertices(rec);
      const points = vertices.map((vertex) => [vertex.x, vertex.y]);
      const flags = firstNumber(rec, 70) ?? 0;
      geometry.push({
        type: 'LWPOLYLINE',
        layer,
        color,
        points,
        vertices,
        closed: (flags & 1) !== 0,
        x: points[0]?.[0],
        y: points[0]?.[1],
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'POLYLINE') {
      const flags = firstNumber(rec, 70) ?? 0;
      const vertices = [];
      while (i < end && pairs[i][0] === 0) {
        const nextType = String(pairs[i][1]).trim().toUpperCase();
        if (nextType === 'VERTEX') {
          const vertexEntity = collectEntityAt(pairs, i, end);
          i = vertexEntity.next;
          const vrec = vertexEntity.rec;
          const vx = firstNumber(vrec, 10);
          const vy = firstNumber(vrec, 20);
          if (vx !== undefined && vy !== undefined) {
            vertices.push({ x: vx, y: vy, bulge: firstNumber(vrec, 42) ?? 0 });
          }
          continue;
        }
        if (nextType === 'SEQEND') {
          i = collectEntityAt(pairs, i, end).next;
        }
        break;
      }
      const points = vertices.map((vertex) => [vertex.x, vertex.y]);
      geometry.push({
        type: 'POLYLINE',
        layer,
        color,
        points,
        vertices,
        closed: (flags & 1) !== 0,
        x: points[0]?.[0],
        y: points[0]?.[1],
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'CIRCLE') {
      const cx = firstNumber(rec, 10) ?? 0;
      const cy = firstNumber(rec, 20) ?? 0;
      geometry.push({
        type: 'CIRCLE',
        layer,
        color,
        x: cx,
        y: cy,
        cx,
        cy,
        radius: firstNumber(rec, 40) ?? 0,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'ARC') {
      const cx = firstNumber(rec, 10) ?? 0;
      const cy = firstNumber(rec, 20) ?? 0;
      geometry.push({
        type: 'ARC',
        layer,
        color,
        x: cx,
        y: cy,
        cx,
        cy,
        radius: firstNumber(rec, 40) ?? 0,
        startAngle: firstNumber(rec, 50) ?? 0,
        endAngle: firstNumber(rec, 51) ?? 0,
        space: spaceOf(rec),
        seq: seq++,
      });
      continue;
    }

    if (type === 'VIEWPORT') {
      viewports.push(parseViewportRecord(rec, layer));
      countOther(layer);
      continue;
    }

    if (type === 'LEADER') {
      leaders.push(parseLeaderRecord(rec, layer, spaceOf(rec)));
      countOther(layer);
      continue;
    }

    if (type === 'HATCH') {
      hatches.push(parseHatchRecord(rec, layer, spaceOf(rec)));
      countOther(layer);
      continue;
    }

    if (GEOMETRY_TYPES.has(type) || TEXT_TYPES.has(type)) {
      countOther(layer);
      continue;
    }

    countOther(layer);
  }

  return { texts, attribs, dimensions, geometry, inserts, hatches, leaders, viewports, otherByLayer, otherCount };
}

function normalizeEntityType(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .trim()
    .toUpperCase()
    .replace(/^(DWG_TYPE_|ENTITY_|ACDB)/, '')
    .replace(/[^A-Z0-9_]/g, '');
}

function normalizePoint(value) {
  if (!value) return null;
  if (Array.isArray(value)) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    return Number.isFinite(x) && Number.isFinite(y)
      ? { x, y, z: Number.isFinite(Number(value[2])) ? Number(value[2]) : 0 }
      : null;
  }
  if (typeof value === 'object') {
    const x = Number(value.x ?? value[0]);
    const y = Number(value.y ?? value[1]);
    const z = Number(value.z ?? value[2]);
    return Number.isFinite(x) && Number.isFinite(y)
      ? { x, y, z: Number.isFinite(z) ? z : 0 }
      : null;
  }
  return null;
}

function arcExtentPoints(cx, cy, radius, startAngle, endAngle) {
  const normalize = (deg) => ((deg % 360) + 360) % 360;
  let sweep = normalize(endAngle - startAngle);
  if (sweep === 0) sweep = 360;
  const start = normalize(startAngle);
  const points = [];
  const addAngle = (deg) => {
    points.push([
      cx + radius * Math.cos(deg * DEG2RAD),
      cy + radius * Math.sin(deg * DEG2RAD),
    ]);
  };
  addAngle(start);
  addAngle(start + sweep);
  for (const cardinal of [0, 90, 180, 270]) {
    const delta = normalize(cardinal - start);
    if (delta > 0 && delta < sweep) addAngle(cardinal);
  }
  return points;
}

/**
 * Compute a real-world bounding box from parsed entities or geometry records.
 *
 * @param {Array<object>} entities
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number } | null}
 */
export function computeBbox(entities) {
  if (!Array.isArray(entities)) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;

    if (entity.bbox && typeof entity.bbox === 'object') {
      add(entity.bbox.minX, entity.bbox.minY);
      add(entity.bbox.maxX, entity.bbox.maxY);
    }

    if (Array.isArray(entity.points)) {
      for (const point of entity.points) {
        if (Array.isArray(point)) add(Number(point[0]), Number(point[1]));
        else if (point && typeof point === 'object') add(Number(point.x), Number(point.y));
      }
    }

    if (Number.isFinite(entity.x1) && Number.isFinite(entity.y1)) add(entity.x1, entity.y1);
    if (Number.isFinite(entity.x2) && Number.isFinite(entity.y2)) add(entity.x2, entity.y2);

    const cx = Number.isFinite(entity.cx) ? entity.cx : (Number.isFinite(entity.x) ? entity.x : undefined);
    const cy = Number.isFinite(entity.cy) ? entity.cy : (Number.isFinite(entity.y) ? entity.y : undefined);
    const radius = Number.isFinite(entity.radius) ? Math.abs(entity.radius) : undefined;
    const type = normalizeEntityType(entity.type);

    if (cx !== undefined && cy !== undefined && radius !== undefined && (type === 'CIRCLE' || type === 'ARC' || type === '')) {
      if (type === 'ARC' && Number.isFinite(entity.startAngle) && Number.isFinite(entity.endAngle)) {
        for (const [px, py] of arcExtentPoints(cx, cy, radius, entity.startAngle, entity.endAngle)) {
          add(px, py);
        }
      } else {
        add(cx - radius, cy - radius);
        add(cx + radius, cy + radius);
      }
    } else if (cx !== undefined && cy !== undefined) {
      add(cx, cy);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }
  return { minX, minY, maxX, maxY };
}

function normalizeHeader(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const insunits = Number.isFinite(Number(source.insunits)) && source.insunits !== null && source.insunits !== undefined
    ? Number(source.insunits)
    : null;
  const units = typeof source.units === 'string' && source.units
    ? source.units
    : insunits !== null
      ? UNIT_NAMES[insunits] ?? null
      : null;
  return {
    acadVersion: source.acadVersion ?? null,
    // 明文 AC10xx 魔数解析出的可读版本名：不是所有引擎都会提供，缺失时不输出该键。
    ...(source.acadVersionName ? { acadVersionName: source.acadVersionName } : {}),
    ...(source.acadVersionMagic ? { acadVersionMagic: source.acadVersionMagic } : {}),
    units,
    insunits,
    extmin: normalizePoint(source.extmin),
    extmax: normalizePoint(source.extmax),
    codepage: source.codepage ?? null,
  };
}

/**
 * Normalize a unified CAD model, enriching it with layer stats, counts and bbox.
 *
 * @param {object} input
 * @returns {object}
 */
export function finalizeModel(input) {
  const model = {
    format: input.format || 'dxf',
    engine: input.engine || 'dxf-native',
    header: normalizeHeader(input.header),
    layers: Array.isArray(input.layers) ? input.layers : [],
    blocks: Array.isArray(input.blocks) ? input.blocks : [],
    texts: Array.isArray(input.texts) ? input.texts : [],
    attribs: Array.isArray(input.attribs) ? input.attribs : [],
    dimensions: Array.isArray(input.dimensions) ? input.dimensions : [],
    geometry: Array.isArray(input.geometry) ? input.geometry : [],
    inserts: Array.isArray(input.inserts) ? input.inserts : [],
    otherCount: Number.isFinite(input.otherCount) ? input.otherCount : 0,
    // paper-space side tables (VIEWPORT / HATCH / LEADER) are not part of counts
    ...(Array.isArray(input.hatches) ? { hatches: input.hatches } : {}),
    ...(Array.isArray(input.leaders) ? { leaders: input.leaders } : {}),
    ...(Array.isArray(input.viewports) ? { viewports: input.viewports } : {}),
  };

  const layerMap = new Map();
  for (const layer of model.layers) {
    if (!layer || !layer.name) continue;
    if (!layerMap.has(layer.name)) {
      layerMap.set(layer.name, {
        name: layer.name,
        color: Number.isFinite(layer.color) ? layer.color : 7,
        off: Boolean(layer.off),
        frozen: Boolean(layer.frozen),
        locked: Boolean(layer.locked),
        ...(layer.trueColor !== undefined ? { trueColor: layer.trueColor } : {}),
        entityCount: 0,
        textCount: 0,
      });
    }
  }

  const ensureLayer = (name) => {
    const key = name || '0';
    if (!layerMap.has(key)) {
      layerMap.set(key, {
        name: key,
        color: 7,
        off: false,
        frozen: false,
        locked: false,
        entityCount: 0,
        textCount: 0,
      });
    }
    return layerMap.get(key);
  };

  let nextSeq = 0;
  const allItems = [
    ...model.texts,
    ...model.attribs,
    ...model.dimensions,
    ...model.geometry,
    ...model.inserts,
  ];
  for (const item of allItems) {
    if (!item || typeof item !== 'object') continue;
    if (!Number.isFinite(item.seq)) item.seq = nextSeq;
    nextSeq = Math.max(nextSeq, item.seq + 1);
    item.layer = item.layer == null ? '0' : String(item.layer);
    const layer = ensureLayer(item.layer);
    layer.entityCount += 1;
    if (item.kind === 'text' || item.kind === 'mtext' || item.kind === 'attrib' || item.kind === 'dimension') {
      layer.textCount += 1;
    }
  }

  for (const [name, count] of Object.entries(input.otherByLayer || {})) {
    if (!Number.isFinite(count) || count <= 0) continue;
    ensureLayer(name).entityCount += count;
  }

  model.layers = [...layerMap.values()];
  model.counts = {
    entities: model.texts.length + model.attribs.length + model.dimensions.length + model.geometry.length + model.inserts.length + model.otherCount,
    texts: model.texts.length,
    attribs: model.attribs.length,
    dimensions: model.dimensions.length,
    geometry: model.geometry.length,
  };

  let bbox = computeBbox(model.geometry);
  if (!bbox) bbox = computeBbox([...model.texts, ...model.attribs, ...model.dimensions, ...model.inserts]);
  if (!bbox && model.header.extmin && model.header.extmax) {
    bbox = {
      minX: Math.min(model.header.extmin.x, model.header.extmax.x),
      minY: Math.min(model.header.extmin.y, model.header.extmax.y),
      maxX: Math.max(model.header.extmin.x, model.header.extmax.x),
      maxY: Math.max(model.header.extmin.y, model.header.extmax.y),
    };
  }
  model.bbox = bbox;
  return model;
}

/**
 * Parse a DXF file buffer into the unified CAD intermediate model.
 *
 * @param {Buffer | Uint8Array | string} buffer
 * @returns {object}
 */
export function parseDxfBuffer(buffer) {
  const text = decodeDxfBuffer(buffer);
  const pairs = tokenizeDxf(text);
  const sections = splitSections(pairs);
  const header = parseHeader(sections.get('HEADER') || []);
  const layers = parseLayers(sections.get('TABLES') || []);
  const blocks = parseBlocks(sections.get('BLOCKS') || []);
  const parsed = parseEntities(sections.get('ENTITIES') || []);

  return finalizeModel({
    format: 'dxf',
    engine: 'dxf-native',
    header,
    layers,
    blocks,
    texts: parsed.texts,
    attribs: parsed.attribs,
    dimensions: parsed.dimensions,
    geometry: parsed.geometry,
    inserts: parsed.inserts,
    hatches: parsed.hatches,
    leaders: parsed.leaders,
    viewports: parsed.viewports,
    otherByLayer: parsed.otherByLayer,
    otherCount: parsed.otherCount,
  });
}
