/**
 * _cad-geometry.mjs — pure Node >= 22 (ESM) CAD geometry & normalisation core.
 *
 * Zero third-party dependencies. Everything in here is deterministic and
 * side-effect free except `tryRasterizeSvgToPng`, which shells out to optional
 * host renderers (rsvg-convert / python cairosvg / headless Chrome|Edge).
 *
 * Groups exported:
 *   1. text & entity normalisation  — extractPlainText, classifyEntitySpace,
 *                                     extractLeaderArrowTip, findNearestLeaderTip
 *   2. viewport & paper→model map   — extractViewports, mapPaperPointToModel
 *   3. bulge polyline / hatch area  — computePolylineLoopArea, extractHatchLoops,
 *                                     pointInPolygon, computeNetArea
 *   4. SVG markers & rasterisation  — parseMarkersArg, injectSvgMarkers,
 *                                     tryRasterizeSvgToPng
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const EPS = 1e-9;
const TWO_PI = Math.PI * 2;

/** Raw drawing-unit → square-metre conversion factors. */
export const UNIT_AREA_SCALE_TO_SQM = Object.freeze({
  mm: 1e-6,
  cm: 1e-4,
  m: 1,
});

/* -------------------------------------------------------------------------- */
/* internal primitives                                                        */
/* -------------------------------------------------------------------------- */

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object') {
    const nested = value.value ?? value.number ?? value.numberValue ?? value.data ?? value.amount;
    if (nested !== undefined && nested !== null && nested !== value) return toNumber(nested);
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Normalise a coordinate-ish value into `{ x, y }` (or null). */
function normalizePoint(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const x = toNumber(value[0]);
    const y = toNumber(value[1]);
    if (x === null || y === null) return null;
    return { x, y };
  }
  if (typeof value === 'object') {
    const hasDirect = value.x !== undefined || value.y !== undefined;
    if (!hasDirect) {
      const nested = value.point ?? value.pos ?? value.position ?? value.coord ?? value.coordinates ?? value.center;
      if (nested && nested !== value) return normalizePoint(nested);
      if (value[0] !== undefined && value[1] !== undefined) return normalizePoint([value[0], value[1]]);
      return null;
    }
    const x = toNumber(value.x ?? value[0]);
    const y = toNumber(value.y ?? value[1]);
    if (x === null || y === null) return null;
    return { x, y };
  }
  return null;
}

/** Normalise a polyline vertex into `{ x, y, bulge }`. */
function normalizeVertex(value) {
  if (value === undefined || value === null) return null;
  let x = null;
  let y = null;
  let bulge = 0;
  if (Array.isArray(value)) {
    x = toNumber(value[0]);
    y = toNumber(value[1]);
    const b = toNumber(value[2]);
    bulge = b === null ? 0 : b;
  } else if (typeof value === 'object') {
    const hasDirect = value.x !== undefined || value.y !== undefined;
    const src = hasDirect
      ? value
      : (value.point ?? value.pos ?? value.coord ?? value.coordinates ?? value.location ?? value);
    if (Array.isArray(src)) {
      x = toNumber(src[0]);
      y = toNumber(src[1]);
    } else if (src && typeof src === 'object') {
      x = toNumber(src.x ?? src[0]);
      y = toNumber(src.y ?? src[1]);
    }
    const b = toNumber(value.bulge ?? value.bulge_value ?? value.bulgeValue ?? value.b);
    bulge = b === null ? 0 : b;
  } else {
    return null;
  }
  if (x === null || y === null) return null;
  return { x, y, bulge };
}

function normalizeVertices(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const item of values) {
    const vertex = normalizeVertex(item);
    if (vertex) out.push(vertex);
  }
  return out;
}

function bboxOf(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let seen = false;
  for (const point of points) {
    const p = normalizePoint(point);
    if (!p) continue;
    seen = true;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!seen) return null;
  return { minX, minY, maxX, maxY };
}

function normalizeBbox(value) {
  if (!value) return null;
  let arr = null;
  if (Array.isArray(value) && value.length >= 4) {
    arr = value.slice(0, 4).map((v) => toNumber(v));
  } else if (typeof value === 'string') {
    const parts = value.split(/[\s,;]+/).filter((s) => s !== '');
    if (parts.length >= 4) arr = parts.slice(0, 4).map((v) => toNumber(v));
  } else if (typeof value === 'object') {
    const minX = toNumber(value.minX ?? value.min_x ?? value.x1 ?? value.left);
    const minY = toNumber(value.minY ?? value.min_y ?? value.y1 ?? value.bottom);
    const maxX = toNumber(value.maxX ?? value.max_x ?? value.x2 ?? value.right);
    const maxY = toNumber(value.maxY ?? value.max_y ?? value.y2 ?? value.top);
    if (minX !== null && minY !== null && maxX !== null && maxY !== null) {
      arr = [minX, minY, maxX, maxY];
    }
  }
  if (!arr || arr.some((n) => n === null || !Number.isFinite(n))) return null;
  return { minX: arr[0], minY: arr[1], maxX: arr[2], maxY: arr[3] };
}

function bboxesIntersect(a, b) {
  if (!a || !b) return false;
  if (a.minX > b.maxX || a.maxX < b.minX) return false;
  if (a.minY > b.maxY || a.maxY < b.minY) return false;
  return true;
}

function bboxArea(bbox) {
  if (!bbox) return 0;
  const w = Math.abs(bbox.maxX - bbox.minX);
  const h = Math.abs(bbox.maxY - bbox.minY);
  return w * h;
}

function extractLayerName(entity) {
  if (!entity || typeof entity !== 'object') return '';
  const seen = new Set();
  const resolve = (value, depth) => {
    if (value === undefined || value === null || depth > 4) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'object') {
      if (seen.has(value)) return '';
      seen.add(value);
      const nested = value.name ?? value.value ?? value.string ?? value.layer ?? value.text;
      return resolve(nested, depth + 1);
    }
    return '';
  };
  const candidates = [entity.layer, entity.layerName, entity.layer_name, entity.Layer, entity.layername];
  for (const candidate of candidates) {
    const name = resolve(candidate, 0);
    if (name) return name;
  }
  return '';
}

function asEntityArray(entities) {
  if (Array.isArray(entities)) return entities;
  if (entities && typeof entities === 'object') {
    if (Array.isArray(entities.entities)) return entities.entities;
    if (Array.isArray(entities.items)) return entities.items;
  }
  return [];
}

function entityTypeOf(entity) {
  if (!entity || typeof entity !== 'object') return '';
  const raw = entity.type ?? entity.entityType ?? entity.entity_type ?? entity.dwgType ?? entity.name ?? entity.className ?? entity.kind ?? entity.objectType;
  let text = '';
  if (raw && typeof raw === 'object') {
    const nested = raw.name ?? raw.value ?? raw.type ?? raw.className ?? '';
    text = String(nested ?? '');
  } else {
    text = String(raw ?? '');
  }
  return text
    .trim()
    .toUpperCase()
    .replace(/^(DWG_TYPE_|ENTITY_|ACDB|ACAD_|DXF_)/, '')
    .replace(/[^A-Z0-9_]/g, '');
}

function firstPointFrom(entity, keys) {
  if (!entity || typeof entity !== 'object') return null;
  for (const key of keys) {
    const point = normalizePoint(entity[key]);
    if (point) return point;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* 1. text & entity normalisation                                             */
/* -------------------------------------------------------------------------- */

const PLAIN_TEXT_KEYS = [
  'text',
  'text_value',
  'textValue',
  'string',
  'value',
  'content',
  'plainText',
  'plain_text',
  'label',
  'texts',
  'values',
  'items',
  'children',
  'lines',
  'displayText',
  'rawText',
];

/**
 * Safely flatten a raw CAD text-ish value (string, number, array, or nested
 * `{ text / value / string }` wrapper — e.g. libredwg `ATTRIB.text` objects)
 * into a single trimmed string. Never throws, cycle-safe.
 */
export function extractPlainText(raw) {
  const chunks = [];
  const seen = new Set();
  const walk = (value, depth) => {
    if (value === undefined || value === null || depth > 16) return;
    const kind = typeof value;
    if (kind === 'string') {
      const cleaned = value.replace(/\s+/g, ' ').trim();
      if (cleaned) chunks.push(cleaned);
      return;
    }
    if (kind === 'number' || kind === 'boolean' || kind === 'bigint') {
      chunks.push(String(value));
      return;
    }
    if (kind !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    let matched = false;
    for (const key of PLAIN_TEXT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const nested = value[key];
      if (nested === undefined || nested === null || nested === value) continue;
      matched = true;
      walk(nested, depth + 1);
    }
    if (!matched) {
      for (const nested of Object.values(value)) walk(nested, depth + 1);
    }
  };
  walk(raw, 0);
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

function isTruthyFlag(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'paper', 'paperspace', 'paper_space', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'n', 'model', 'modelspace', 'model_space', 'off'].includes(text)) return false;
  }
  return null;
}

const PAPER_SPACE_PATTERN = /paper[\s_-]*space/i;
const MODEL_SPACE_PATTERN = /model[\s_-]*space/i;

/**
 * Detect the layout space of a raw CAD entity.
 * Returns `'paper' | 'model' | null` when no hint is present.
 */
function detectSpaceHint(entity) {
  if (!entity || typeof entity !== 'object') return null;

  let explicitModel = false;
  const noteModel = () => {
    explicitModel = true;
  };

  // 1. explicit space string (space === 'paper')
  const spaceStrings = [entity.space, entity.entitySpace, entity.entity_space, entity.spaceName, entity.space_name, entity.blockSpace];
  for (const candidate of spaceStrings) {
    if (typeof candidate !== 'string') continue;
    const text = candidate.trim().toLowerCase();
    if (!text) continue;
    if (text === 'paper' || text === 'paperspace' || text === 'paper_space') return 'paper';
    if (text === 'model' || text === 'modelspace' || text === 'model_space') noteModel();
  }

  // 2. boolean / numeric paper-space flags
  const flagValues = [
    entity.inPaperSpace,
    entity.in_paper_space,
    entity.isPaperSpace,
    entity.is_paper_space,
    entity.paperSpace,
    entity.paperspace,
    entity.paper_space,
  ];
  for (const flag of flagValues) {
    const truthy = isTruthyFlag(flag);
    if (truthy === true) return 'paper';
    if (truthy === false) noteModel();
  }

  // 3. group code 67 (1 = paper space, 0 = model space)
  const code67Sources = [
    entity.code67,
    entity.code_67,
    entity.group67,
    entity.g67,
    entity['67'],
    entity.codes && (entity.codes[67] ?? entity.codes['67']),
    entity.groupCodes && (entity.groupCodes[67] ?? entity.groupCodes['67']),
    entity.groups && (entity.groups[67] ?? entity.groups['67']),
  ];
  for (const source of code67Sources) {
    const value = toNumber(source);
    if (value === 1) return 'paper';
    if (value === 0) noteModel();
  }

  // 4. owner block record / layout name hints (e.g. `*Paper_Space`)
  const ownerSources = [
    entity.ownerBlockRecord,
    entity.owner_block_record,
    entity.ownerBlockName,
    entity.owner_block_name,
    entity.owner,
    entity.ownerHandle,
    entity.blockRecord,
    entity.block_record,
    entity.layout,
    entity.layoutName,
    entity.layout_name,
    entity.paperSpaceName,
  ];
  for (const source of ownerSources) {
    let text = '';
    if (typeof source === 'string') text = source;
    else if (source && typeof source === 'object') {
      const nested = (source.name ?? source.value ?? source.string ?? source.handle ?? '');
      text = typeof nested === 'string' ? nested : String(nested ?? '');
    }
    if (!text) continue;
    if (PAPER_SPACE_PATTERN.test(text)) return 'paper';
    if (MODEL_SPACE_PATTERN.test(text)) noteModel();
  }

  return explicitModel ? 'model' : null;
}

/**
 * Classify a raw CAD entity as `'paper'` or `'model'` space.
 * Recognises `inPaperSpace`, `space === 'paper'`, `paperSpace === 1`,
 * group code 67 and `ownerBlockRecord` containing `PAPER_SPACE`.
 */
export function classifyEntitySpace(entity) {
  return detectSpaceHint(entity) ?? 'model';
}

const LEADER_VERTEX_CONTAINERS = ['vertices', 'points', 'leaderLines', 'leaders', 'leader_lines', 'leaderLinePoints', 'leader_line_points', 'lineVertices', 'coords'];
const LEADER_BRANCH_KEYS = ['vertices', 'points', 'vertexList', 'vertex_list', 'pointsList'];

function collectPointsDeep(value, out, depth = 0) {
  if (value === undefined || value === null || depth > 6) return;
  if (Array.isArray(value)) {
    const point = normalizePoint(value);
    if (point) {
      out.push(point);
      return;
    }
    for (const item of value) collectPointsDeep(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const key of LEADER_BRANCH_KEYS) {
      if (value[key] !== undefined && value[key] !== null) {
        collectPointsDeep(value[key], out, depth + 1);
        if (out.length) return;
      }
    }
    const point = normalizePoint(value);
    if (point) out.push(point);
  }
}

function collectLeaderVertices(entity) {
  for (const key of LEADER_VERTEX_CONTAINERS) {
    const source = entity[key];
    if (source === undefined || source === null) continue;
    const bucket = [];
    collectPointsDeep(source, bucket);
    if (bucket.length) return bucket;
  }
  return [];
}

const LEADER_TIP_KEYS = [
  'arrowTip',
  'arrow_tip',
  'arrowHead',
  'arrow_head',
  'arrowhead',
  'arrowHeadPoint',
  'arrow_head_point',
  'arrowPoint',
  'leaderTip',
  'tip',
  'lastLeaderPoint',
  'last_leader_point',
  'annotationPoint',
];

/**
 * Extract arrow tip geometry from a `LEADER` / `MLEADER` (libredwg JSON or DXF
 * mapped) entity. Returns `{ arrowTip, vertices, layer, space }` or `null`.
 *
 * Strategy: an explicit arrow-tip field wins; otherwise the first vertex of
 * the leader vertex chain (DXF LEADER order: arrowhead first) is used.
 */
export function extractLeaderArrowTip(entity) {
  if (!entity || typeof entity !== 'object') return null;
  const vertices = collectLeaderVertices(entity);
  const explicit = firstPointFrom(entity, LEADER_TIP_KEYS);
  const arrowTip = explicit ?? vertices[0] ?? null;
  if (!arrowTip) return null;
  return {
    arrowTip: { x: arrowTip.x, y: arrowTip.y },
    vertices: vertices.map((p) => ({ x: p.x, y: p.y })),
    layer: extractLayerName(entity),
    space: classifyEntitySpace(entity),
  };
}

/**
 * Find the nearest leader arrow tip to `point` within the same drawing space.
 * `leaders` may hold raw entities or already-normalised
 * `{ arrowTip, vertices, layer, space }` records.
 * Returns `{ arrowTip, distance, layer }` or `null`.
 */
export function findNearestLeaderTip(point, leaders, maxDist = 2000) {
  const target = normalizePoint(point);
  if (!target) return null;
  const limit = toNumber(maxDist) ?? 2000;
  const wantedSpace = point && typeof point === 'object' ? detectSpaceHint(point) : null;
  let best = null;
  for (const entry of Array.isArray(leaders) ? leaders : []) {
    if (!entry || typeof entry !== 'object') continue;
    const hasNormalizedTip = Boolean(entry.arrowTip && normalizePoint(entry.arrowTip));
    const info = hasNormalizedTip ? entry : extractLeaderArrowTip(entry);
    if (!info) continue;
    const tip = normalizePoint(info.arrowTip);
    if (!tip) continue;
    const leaderSpace = detectSpaceHint(info) ?? 'model';
    if (wantedSpace && leaderSpace !== wantedSpace) continue;
    const distance = Math.hypot(tip.x - target.x, tip.y - target.y);
    if (!Number.isFinite(distance) || distance > limit) continue;
    if (!best || distance < best.distance) {
      best = {
        arrowTip: { x: tip.x, y: tip.y },
        distance,
        layer: typeof info.layer === 'string' ? info.layer : extractLayerName(entry),
      };
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* 2. viewport extraction & paper → model mapping                             */
/* -------------------------------------------------------------------------- */

function normalizeViewportId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : trimmed;
  }
  return raw;
}

function normalizeViewport(entity) {
  const numberRaw = toNumber(
    entity.number ?? entity.viewportNumber ?? entity.viewport_number ?? entity.viewportId ?? entity.id ?? entity.index,
  );
  const idRaw = entity.id ?? entity.handle ?? entity.handleHex ?? entity.handle_hex ?? entity.viewportId ?? entity.number ?? entity.index;
  const id = normalizeViewportId(idRaw);
  const status = toNumber(entity.status ?? entity.statusFlags ?? entity.status_flag ?? entity.statusCode ?? entity.flags);
  const isOverallPaperViewport = id === 1 || numberRaw === 1 || status === 1;

  const layoutRaw = entity.layout ?? entity.layoutName ?? entity.layout_name ?? entity.paperSpaceName ?? entity.blockName ?? entity.ownerBlockRecord ?? entity.owner;
  let layout = '';
  if (typeof layoutRaw === 'string') layout = layoutRaw.trim();
  else if (layoutRaw && typeof layoutRaw === 'object') {
    const nested = layoutRaw.name ?? layoutRaw.value ?? layoutRaw.string;
    layout = typeof nested === 'string' ? nested.trim() : '';
  }

  const paperCenterRaw = firstPointFrom(entity, [
    'paperCenter',
    'paper_center',
    'paperSpaceCenter',
    'paper_space_center',
    'centerPaper',
    'center',
    'centre',
    'centerPoint',
    'center_point',
  ]) ?? { x: 0, y: 0 };
  const paperWidth = toNumber(entity.paperWidth ?? entity.paper_width ?? entity.width ?? entity.viewportWidth ?? entity.viewport_width);
  const paperHeight = toNumber(entity.paperHeight ?? entity.paper_height ?? entity.height ?? entity.viewportHeight ?? entity.viewport_height);

  const paperBbox = paperWidth !== null && paperHeight !== null
    ? {
      minX: paperCenterRaw.x - paperWidth / 2,
      minY: paperCenterRaw.y - paperHeight / 2,
      maxX: paperCenterRaw.x + paperWidth / 2,
      maxY: paperCenterRaw.y + paperHeight / 2,
    }
    : null;

  const viewCenter = firstPointFrom(entity, [
    'viewCenter',
    'view_center',
    'viewCenterPoint',
    'view_center_point',
    'centerModel',
    'modelCenter',
    'model_center',
    'viewCenterPointModel',
  ]) ?? { x: 0, y: 0 };
  const viewTarget = firstPointFrom(entity, ['viewTarget', 'view_target', 'target', 'viewTargetPoint', 'view_target_point']) ?? { x: 0, y: 0 };
  const viewHeight = toNumber(entity.viewHeight ?? entity.view_height ?? entity.modelHeight ?? entity.model_height ?? entity.heightInModel);
  const twistAngle = toNumber(entity.twistAngle ?? entity.twist_angle ?? entity.twist ?? entity.angle ?? entity.rotation) ?? 0;
  const scale = viewHeight !== null && viewHeight > 0 && paperHeight !== null ? paperHeight / viewHeight : null;

  return {
    id,
    number: numberRaw,
    status,
    layout,
    isOverallPaperViewport,
    paperCenter: { x: paperCenterRaw.x, y: paperCenterRaw.y },
    paperWidth,
    paperHeight,
    paperBbox,
    viewCenter: { x: viewCenter.x, y: viewCenter.y },
    viewTarget: { x: viewTarget.x, y: viewTarget.y },
    viewHeight,
    twistAngle,
    scale,
    layer: extractLayerName(entity),
    space: classifyEntitySpace(entity),
  };
}

function isViewportEntity(entity) {
  const type = entityTypeOf(entity);
  return type === 'VIEWPORT' || type === 'VPORT' || type === 'VIEWPORT_ENTITY';
}

/**
 * Extract `VIEWPORT` entities (libredwg JSON or DXF-mapped) and normalise the
 * paper↔model mapping parameters. Overall paper-space viewports
 * (`id === 1` / `number === 1` / `status === 1`) are flagged, not dropped.
 */
export function extractViewports(entities) {
  const viewports = [];
  for (const entity of asEntityArray(entities)) {
    if (!entity || typeof entity !== 'object') continue;
    if (!isViewportEntity(entity)) continue;
    viewports.push(normalizeViewport(entity));
  }
  return viewports;
}

function rotatePoint(point, angleRad) {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  return {
    x: point.x * cos - point.y * sin,
    y: point.x * sin + point.y * cos,
  };
}

/**
 * Project a paper-space point into model space through the smallest non-overall
 * viewport whose paper bbox contains the point:
 *   paperCenter → scale by 1/scale → inverse twist → + (viewCenter + viewTarget)
 * Returns `{ matched, viewport, modelPoint }`.
 */
export function mapPaperPointToModel(point, viewports) {
  const target = normalizePoint(point);
  const result = { matched: false, viewport: null, modelPoint: null };
  if (!target) return result;
  const candidates = [];
  for (const viewport of Array.isArray(viewports) ? viewports : []) {
    if (!viewport || typeof viewport !== 'object') continue;
    if (viewport.isOverallPaperViewport) continue;
    if (!viewport.paperBbox) continue;
    const scale = toNumber(viewport.scale);
    if (scale === null || !(scale > 0)) continue;
    const bbox = viewport.paperBbox;
    if (target.x < bbox.minX - EPS || target.x > bbox.maxX + EPS) continue;
    if (target.y < bbox.minY - EPS || target.y > bbox.maxY + EPS) continue;
    const area = bboxArea(bbox);
    candidates.push({ viewport, area });
  }
  if (!candidates.length) return result;
  candidates.sort((a, b) => a.area - b.area);
  const viewport = candidates[0].viewport;
  const center = normalizePoint(viewport.paperCenter) ?? { x: 0, y: 0 };
  const viewCenter = normalizePoint(viewport.viewCenter) ?? { x: 0, y: 0 };
  const viewTarget = normalizePoint(viewport.viewTarget) ?? { x: 0, y: 0 };
  const scale = toNumber(viewport.scale);
  const twistDeg = toNumber(viewport.twistAngle) ?? 0;
  const scaled = { x: (target.x - center.x) / scale, y: (target.y - center.y) / scale };
  const rotated = rotatePoint(scaled, (-twistDeg * Math.PI) / 180);
  return {
    matched: true,
    viewport,
    modelPoint: {
      x: rotated.x + viewCenter.x + viewTarget.x,
      y: rotated.y + viewCenter.y + viewTarget.y,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 3. bulge polyline loops, hatch boundaries, net area                        */
/* -------------------------------------------------------------------------- */

function arcSamples(a, b, bulge, steps) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const chord = Math.hypot(dx, dy);
  if (chord < EPS) return [];
  const absBulge = Math.abs(bulge);
  const theta = 4 * Math.atan(absBulge);
  const halfSin = Math.sin(theta / 2);
  if (Math.abs(halfSin) < EPS) return [];
  const radius = chord / (2 * halfSin);
  // signed distance from chord midpoint to arc centre along the left normal
  const offset = ((chord / 2) * (1 - bulge * bulge)) / (2 * bulge);
  const nx = -dy / chord;
  const ny = dx / chord;
  const cx = (a.x + b.x) / 2 + nx * offset;
  const cy = (a.y + b.y) / 2 + ny * offset;
  const startAngle = Math.atan2(a.y - cy, a.x - cx);
  const sweep = 4 * Math.atan(bulge); // signed: >0 → counter-clockwise
  const points = [];
  for (let i = 1; i < steps; i += 1) {
    const angle = startAngle + sweep * (i / steps);
    points.push({ x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) });
  }
  return points;
}

function arcStepCount(theta) {
  const step = Math.PI / 18; // ~10 degrees
  return Math.max(2, Math.min(96, Math.ceil(Math.abs(theta) / step)));
}

/**
 * Signed area of a (possibly bulge-carrying) polyline loop:
 * shoelace for the chords plus signed circular-segment bow area
 * `½R²(θ − sinθ)` per arc segment.
 *
 * Returns `{ signedArea, area, bbox, samplePoints }`.
 */
export function computePolylineLoopArea(vertices, closed = true) {
  const points = normalizeVertices(vertices);
  if (points.length === 0) return { signedArea: 0, area: 0, bbox: null, samplePoints: [] };
  if (points.length === 1) {
    const only = { x: points[0].x, y: points[0].y };
    return { signedArea: 0, area: 0, bbox: bboxOf([only]), samplePoints: [only] };
  }
  const segmentCount = closed ? points.length : points.length - 1;
  let signedArea = 0;
  const samplePoints = [];
  for (let i = 0; i < segmentCount; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    signedArea += 0.5 * (a.x * b.y - b.x * a.y);
    samplePoints.push({ x: a.x, y: a.y });
    const bulge = toNumber(a.bulge) ?? 0;
    if (Math.abs(bulge) < 1e-12) continue;
    const chord = Math.hypot(b.x - a.x, b.y - a.y);
    if (chord < EPS) continue;
    const theta = 4 * Math.atan(Math.abs(bulge));
    const halfSin = Math.sin(theta / 2);
    if (Math.abs(halfSin) < EPS) continue;
    const radius = chord / (2 * halfSin);
    signedArea += Math.sign(bulge) * 0.5 * radius * radius * (theta - Math.sin(theta));
    for (const sample of arcSamples(a, b, bulge, arcStepCount(theta))) samplePoints.push(sample);
  }
  if (!closed) {
    const last = points[points.length - 1];
    samplePoints.push({ x: last.x, y: last.y });
  }
  return {
    signedArea,
    area: Math.abs(signedArea),
    bbox: bboxOf(samplePoints),
    samplePoints,
  };
}

function verticesToSegments(vertices, closed) {
  const segments = [];
  if (!Array.isArray(vertices) || vertices.length < 2) return segments;
  const count = closed ? vertices.length : vertices.length - 1;
  for (let i = 0; i < count; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    segments.push({ start: { x: a.x, y: a.y }, end: { x: b.x, y: b.y }, bulge: toNumber(a.bulge) ?? 0 });
  }
  return segments;
}

function angleToRadians(value, edge) {
  const n = toNumber(value);
  if (n === null) return 0;
  const hint = String(edge?.angleUnit ?? edge?.angle_unit ?? edge?.angleUnits ?? edge?.angle_units ?? '').toLowerCase();
  if (hint.startsWith('rad')) return n;
  if (hint.startsWith('deg')) return (n * Math.PI) / 180;
  return Math.abs(n) > TWO_PI + 1e-9 ? (n * Math.PI) / 180 : n;
}

function resolveCcw(edge) {
  const raw = edge?.ccw ?? edge?.isCcw ?? edge?.is_ccw ?? edge?.counterClockwise ?? edge?.counter_clockwise ?? edge?.counter_clockwise_flag;
  const flag = isTruthyFlag(raw);
  return flag === null ? true : flag;
}

function arcBulge(center, start, end, ccw) {
  const a1 = Math.atan2(start.y - center.y, start.x - center.x);
  const a2 = Math.atan2(end.y - center.y, end.x - center.x);
  let delta;
  if (ccw === false) {
    delta = -(((a1 - a2) % TWO_PI + TWO_PI) % TWO_PI);
  } else {
    delta = ((a2 - a1) % TWO_PI + TWO_PI) % TWO_PI;
  }
  if (Math.abs(delta) < 1e-9) return 0;
  return Math.tan(delta / 4);
}

const EDGE_TYPE_NUMBERS = { 1: 'line', 2: 'arc', 3: 'ellipse', 4: 'spline' };

function edgeTypeOf(edge) {
  const raw = edge?.type ?? edge?.edgeType ?? edge?.edge_type ?? edge?.curve_type ?? edge?.curveType ?? edge?.kind ?? edge?.name ?? edge?.entityType;
  if (raw === undefined || raw === null || raw === '') {
    const center = firstPointFrom(edge, ['center', 'centre']);
    const radius = toNumber(edge?.radius);
    if (center && radius !== null) return 'arc';
    return 'line';
  }
  if (typeof raw === 'number' || /^\d+$/.test(String(raw).trim())) {
    const mapped = EDGE_TYPE_NUMBERS[Number(raw)];
    if (mapped) return mapped;
  }
  const text = String(raw).trim().toLowerCase().replace(/^(dxf_|dwg_|hatch_|edge_)/, '').replace(/[^a-z]/g, '');
  if (text.startsWith('circle')) return 'circle';
  if (text.startsWith('ellip')) return 'ellipse';
  if (text.startsWith('spline')) return 'spline';
  if (text.startsWith('poly')) return 'polyline';
  if (text.startsWith('arc')) return 'arc';
  if (text.startsWith('line') || text.startsWith('seg')) return 'line';
  const center = firstPointFrom(edge, ['center', 'centre']);
  const radius = toNumber(edge?.radius);
  if (center && radius !== null) return 'arc';
  return 'line';
}

const EDGE_START_KEYS = ['start', 'startPoint', 'start_point', 'firstEndPoint', 'first_endpoint', 'point1', 'from', 'p1', 'begin'];
const EDGE_END_KEYS = ['end', 'endPoint', 'end_point', 'secondEndPoint', 'second_endpoint', 'point2', 'to', 'p2', 'finish'];
const EDGE_CENTER_KEYS = ['center', 'centre', 'centerPoint', 'center_point', 'arcCenter', 'arc_center'];

function ellipseSegments(edge) {
  const center = firstPointFrom(edge, EDGE_CENTER_KEYS);
  const major = firstPointFrom(edge, ['majorAxisEndPoint', 'major_axis_endpoint', 'majorAxis', 'major_axis', 'major', 'axis']);
  if (!center || !major) return [];
  const ratio = toNumber(edge.ratio ?? edge.minor_axis_ratio ?? edge.minorAxisRatio ?? edge.axis_ratio ?? edge.axisRatio) ?? 1;
  const startParam = angleToRadians(edge.startAngle ?? edge.start_angle ?? edge.startParam ?? edge.start_param ?? 0, edge) ?? 0;
  const endParam = angleToRadians(edge.endAngle ?? edge.end_angle ?? edge.endParam ?? edge.end_param ?? 0, edge);
  let sweep = endParam - startParam;
  if (!(sweep > 1e-9)) {
    // missing or equal angles → full ellipse
    sweep = TWO_PI;
  }
  const minor = { x: -major.y * ratio, y: major.x * ratio };
  const pointAt = (t) => ({
    x: center.x + major.x * Math.cos(t) + minor.x * Math.sin(t),
    y: center.y + major.y * Math.cos(t) + minor.y * Math.sin(t),
  });
  const steps = Math.max(12, Math.min(128, Math.ceil(Math.abs(sweep) / (Math.PI / 24))));
  const segments = [];
  let previous = pointAt(startParam);
  for (let i = 1; i <= steps; i += 1) {
    const current = pointAt(startParam + sweep * (i / steps));
    segments.push({ start: previous, end: current, bulge: 0 });
    previous = current;
  }
  return segments;
}

function splineSegments(edge) {
  const rawPoints = edge.fitPoints ?? edge.fit_points ?? edge.fit_pts ?? edge.controlPoints ?? edge.control_points ?? edge.points ?? edge.vertices;
  const points = normalizeVertices(rawPoints);
  if (points.length < 2) return [];
  const closed = edge.closed === true || edge.is_closed === true || edge.isClosed === true;
  const chain = closed ? [...points, points[0]] : points;
  const segments = [];
  for (let i = 0; i < chain.length - 1; i += 1) {
    segments.push({ start: { x: chain[i].x, y: chain[i].y }, end: { x: chain[i + 1].x, y: chain[i + 1].y }, bulge: 0 });
  }
  return segments;
}

function circleSegments(edge) {
  const center = firstPointFrom(edge, EDGE_CENTER_KEYS);
  const radius = toNumber(edge.radius ?? edge.r);
  if (!center || radius === null || radius <= 0) return [];
  const left = { x: center.x - radius, y: center.y };
  const right = { x: center.x + radius, y: center.y };
  return [
    { start: left, end: right, bulge: 1 },
    { start: right, end: left, bulge: 1 },
  ];
}

function edgeToSegments(edge) {
  if (edge === undefined || edge === null) return [];
  if (Array.isArray(edge)) {
    const points = normalizeVertices(edge);
    return verticesToSegments(points, true);
  }
  if (typeof edge !== 'object') return [];
  const type = edgeTypeOf(edge);
  if (type === 'circle') return circleSegments(edge);
  if (type === 'ellipse') return ellipseSegments(edge);
  if (type === 'spline') return splineSegments(edge);
  if (type === 'polyline') {
    const rawPoints = edge.vertices ?? edge.points ?? edge.vertexList ?? edge.vertex_list;
    const points = normalizeVertices(rawPoints);
    const closed = edge.closed !== false && edge.is_closed !== false;
    return verticesToSegments(points, closed);
  }
  const start = firstPointFrom(edge, EDGE_START_KEYS);
  const end = firstPointFrom(edge, EDGE_END_KEYS);
  const center = firstPointFrom(edge, EDGE_CENTER_KEYS);
  const radius = toNumber(edge.radius ?? edge.r);
  if (type === 'arc' || (center && radius !== null && (!start || !end))) {
    let p1 = start;
    let p2 = end;
    const startAngleRaw = edge.startAngle ?? edge.start_angle ?? edge.angle1 ?? edge.startAngleDeg;
    const endAngleRaw = edge.endAngle ?? edge.end_angle ?? edge.angle2 ?? edge.endAngleDeg;
    const a1 = toNumber(startAngleRaw);
    const a2 = toNumber(endAngleRaw);
    if (center && radius !== null && a1 !== null && a2 !== null) {
      const r1 = angleToRadians(a1, edge);
      const r2 = angleToRadians(a2, edge);
      p1 = p1 ?? { x: center.x + radius * Math.cos(r1), y: center.y + radius * Math.sin(r1) };
      p2 = p2 ?? { x: center.x + radius * Math.cos(r2), y: center.y + radius * Math.sin(r2) };
    }
    if (p1 && p2 && center) {
      return [{ start: p1, end: p2, bulge: arcBulge(center, p1, p2, resolveCcw(edge)) }];
    }
    if (p1 && p2) return [{ start: p1, end: p2, bulge: 0 }];
    return [];
  }
  if (start && end) return [{ start, end, bulge: 0 }];
  return [];
}

function chainSegments(segments) {
  const vertices = [];
  if (!segments.length) return vertices;
  let scaleRef = 1;
  for (const segment of segments) {
    scaleRef = Math.max(
      scaleRef,
      Math.abs(segment.start.x),
      Math.abs(segment.start.y),
      Math.abs(segment.end.x),
      Math.abs(segment.end.y),
    );
  }
  const tolerance = 1e-9 * scaleRef * 1e3;
  for (const segment of segments) {
    const bulge = toNumber(segment.bulge) ?? 0;
    if (!vertices.length) {
      vertices.push({ x: segment.start.x, y: segment.start.y, bulge });
      vertices.push({ x: segment.end.x, y: segment.end.y, bulge: 0 });
      continue;
    }
    const last = vertices[vertices.length - 1];
    if (Math.hypot(last.x - segment.start.x, last.y - segment.start.y) <= tolerance) {
      last.bulge = bulge;
      vertices.push({ x: segment.end.x, y: segment.end.y, bulge: 0 });
    } else {
      vertices.push({ x: segment.start.x, y: segment.start.y, bulge });
      vertices.push({ x: segment.end.x, y: segment.end.y, bulge: 0 });
    }
  }
  if (vertices.length > 2) {
    const first = vertices[0];
    const last = vertices[vertices.length - 1];
    if (Math.hypot(last.x - first.x, last.y - first.y) <= tolerance) vertices.pop();
  }
  return vertices;
}

function verticesFromEdges(edges) {
  const segments = [];
  for (const edge of Array.isArray(edges) ? edges : []) {
    for (const segment of edgeToSegments(edge)) segments.push(segment);
  }
  return chainSegments(segments);
}

function isEdgeLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.x !== undefined || value.y !== undefined) return false;
  const keys = [
    'type',
    'edgeType',
    'edge_type',
    'curve_type',
    'curveType',
    'kind',
    'start',
    'startPoint',
    'start_point',
    'end',
    'endPoint',
    'end_point',
    'center',
    'centre',
    'radius',
    'firstEndPoint',
    'first_endpoint',
    'secondEndPoint',
    'second_endpoint',
    'majorAxisEndPoint',
    'major_axis_endpoint',
  ];
  return keys.some((key) => value[key] !== undefined && value[key] !== null);
}

function verticesFromMaybeNested(value) {
  if (Array.isArray(value)) return normalizeVertices(value);
  if (value && typeof value === 'object') {
    const nested = value.vertices ?? value.points ?? value.vertexList ?? value.vertex_list;
    if (nested !== undefined && nested !== value) return normalizeVertices(nested);
  }
  return [];
}

function applyBulgeList(vertices, path) {
  const bulges = path?.bulges ?? path?.bulgeList ?? path?.bulge_list;
  if (!Array.isArray(bulges)) return vertices;
  return vertices.map((vertex, index) => {
    const bulge = toNumber(bulges[index]);
    if (bulge === null) return vertex;
    if (vertex.bulge && Math.abs(vertex.bulge) > 0) return vertex;
    return { ...vertex, bulge };
  });
}

function pathToVertices(pathData) {
  if (Array.isArray(pathData)) {
    const items = pathData.filter((item) => item !== undefined && item !== null);
    if (!items.length) return [];
    if (items.every((item) => isEdgeLike(item))) return verticesFromEdges(items);
    return normalizeVertices(items);
  }
  if (!pathData || typeof pathData !== 'object') return [];
  const vertexCandidates = [
    pathData.vertices,
    pathData.points,
    pathData.polylineVertices,
    pathData.polyline_vertices,
    pathData.polyline,
    pathData.pts,
    pathData.vertexList,
    pathData.vertex_list,
    pathData.vertexes,
  ];
  for (const candidate of vertexCandidates) {
    const vertices = verticesFromMaybeNested(candidate);
    if (vertices.length >= 2) return applyBulgeList(vertices, pathData);
  }
  const edgeCandidates = [
    pathData.edges,
    pathData.segs,
    pathData.segments,
    pathData.edgeList,
    pathData.edge_list,
    pathData.boundaryEdges,
    pathData.sourceBoundaryObjects,
    pathData.geometry,
    pathData.edge_data,
  ];
  for (const candidate of edgeCandidates) {
    if (Array.isArray(candidate) && candidate.length) {
      if (candidate.every((item) => isEdgeLike(item))) {
        const vertices = verticesFromEdges(candidate);
        if (vertices.length >= 2) return vertices;
      } else {
        const vertices = normalizeVertices(candidate);
        if (vertices.length >= 2) return applyBulgeList(vertices, pathData);
      }
    }
  }
  return [];
}

function isPointLike(value) {
  if (Array.isArray(value)) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    return value.length >= 2 && Number.isFinite(x) && Number.isFinite(y);
  }
  if (!value || typeof value !== 'object') return false;
  return toNumber(value.x) !== null && toNumber(value.y) !== null;
}

/**
 * Accept either a list of paths ([{ vertices }, { edges }]) or a flat list of
 * points / edges describing a single path, and normalise to a path list.
 */
function collectHatchPaths(entity) {
  const paths = [];
  const push = (candidate) => {
    if (!Array.isArray(candidate) || !candidate.length) return;
    const items = candidate.filter((item) => item !== undefined && item !== null);
    if (!items.length) return;
    const flat = items.every((item) => isPointLike(item) || isEdgeLike(item));
    if (flat) {
      paths.push(items);
      return;
    }
    for (const item of items) {
      if (item === undefined || item === null) continue;
      if (Array.isArray(item)) {
        if (item.length) paths.push(item);
        continue;
      }
      if (typeof item === 'object') paths.push(item);
    }
  };
  const containers = [
    entity,
    entity.hatch,
    entity.hatchData,
    entity.hatch_data,
    entity.boundary,
    entity.boundaries,
    entity.data,
    entity.geometry,
  ];
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    push(
      container.paths
      ?? container.boundaryPaths
      ?? container.boundary_paths
      ?? container.loops
      ?? container.boundaryPathList
      ?? container.boundary_path_list
      ?? container.pathList
      ?? container.path_list
      ?? container.boundaryPathsList
      ?? container.pathsList
      ?? container.boundaryPathData,
    );
  }
  if (!paths.length) {
    const type = entityTypeOf(entity);
    const looksHatch = !type || type.includes('HATCH');
    if (looksHatch) {
      const single = entity.edges ?? entity.segs ?? entity.segments ?? entity.vertices ?? entity.points;
      if (Array.isArray(single) && single.length >= 2) paths.push(single);
    }
  }
  return paths;
}

/**
 * Extract boundary loops from a `HATCH` entity (libredwg JSON or DXF-mapped).
 * Supports polyline loops (with bulge) and line / arc / circle / ellipse /
 * spline edges. Each loop carries `{ area, signedArea, bbox, samplePoints,
 * vertices, layer }`.
 */
export function extractHatchLoops(entity) {
  if (!entity || typeof entity !== 'object') return [];
  const layer = extractLayerName(entity);
  const loops = [];
  for (const rawPath of collectHatchPaths(entity)) {
    const vertices = pathToVertices(rawPath);
    if (vertices.length < 2) continue;
    const computed = computePolylineLoopArea(vertices, true);
    if (!computed || !(computed.area > 0) || computed.samplePoints.length < 3) continue;
    loops.push({
      area: computed.area,
      signedArea: computed.signedArea,
      bbox: computed.bbox,
      samplePoints: computed.samplePoints,
      vertices,
      layer,
    });
  }
  return loops;
}

function pointOnSegment(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const tolerance = 1e-9 * Math.max(1, Math.abs(a.x), Math.abs(a.y), Math.abs(b.x), Math.abs(b.y));
  if (lengthSq < EPS) return Math.hypot(point.x - a.x, point.y - a.y) <= tolerance;
  const cross = (point.x - a.x) * dy - (point.y - a.y) * dx;
  const distance = Math.abs(cross) / Math.sqrt(lengthSq);
  if (distance > tolerance) return false;
  const dot = (point.x - a.x) * dx + (point.y - a.y) * dy;
  if (dot < -tolerance * Math.sqrt(lengthSq)) return false;
  if (dot > lengthSq + tolerance * Math.sqrt(lengthSq)) return false;
  return true;
}

/**
 * Even-odd point-in-polygon ray casting with boundary points treated as inside.
 * `polygon` may be a point array or a loop object carrying `samplePoints`.
 */
export function pointInPolygon(point, polygon) {
  const target = normalizePoint(point);
  let points = [];
  if (Array.isArray(polygon)) points = polygon.map(normalizePoint).filter(Boolean);
  else if (polygon && Array.isArray(polygon.samplePoints)) points = polygon.samplePoints.map(normalizePoint).filter(Boolean);
  if (!target || points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[i];
    const b = points[j];
    if (pointOnSegment(target, a, b)) return true;
    const crosses = (a.y > target.y) !== (b.y > target.y);
    if (crosses) {
      const xIntersection = ((b.x - a.x) * (target.y - a.y)) / (b.y - a.y) + a.x;
      if (target.x < xIntersection) inside = !inside;
    }
  }
  return inside;
}

function normalizeUnit(rawUnit) {
  const unit = String(rawUnit ?? 'mm').trim().toLowerCase();
  if (unit === 'millimeter' || unit === 'millimeters' || unit === 'millimetre' || unit === 'millimetres') return 'mm';
  if (unit === 'centimeter' || unit === 'centimeters' || unit === 'centimetre' || unit === 'centimetres') return 'cm';
  if (unit === 'meter' || unit === 'meters' || unit === 'metre' || unit === 'metres') return 'm';
  return unit;
}

function normalizeLayerFilter(layer) {
  if (layer === undefined || layer === null) return null;
  const list = Array.isArray(layer) ? layer : String(layer).split(/[;,]/);
  const set = new Set();
  for (const item of list) {
    const name = String(item ?? '').trim().toLowerCase();
    if (!name) continue;
    if (name === '*' || name === 'any' || name === 'all') return null;
    set.add(name);
  }
  return set.size ? set : null;
}

function prepareLoop(loop) {
  if (!loop) return null;
  if (Array.isArray(loop)) {
    const computed = computePolylineLoopArea(loop, true);
    if (!(computed.area > 0)) return null;
    return { ...computed, layer: '' };
  }
  if (typeof loop !== 'object') return null;
  let area = toNumber(loop.area);
  let samplePoints = Array.isArray(loop.samplePoints) ? loop.samplePoints.map(normalizePoint).filter(Boolean) : [];
  let bbox = normalizeBbox(loop.bbox);
  if ((area === null || samplePoints.length < 3) && Array.isArray(loop.vertices) && loop.vertices.length >= 2) {
    const computed = computePolylineLoopArea(loop.vertices, true);
    area = computed.area;
    samplePoints = computed.samplePoints;
    bbox = computed.bbox ?? bbox;
  }
  if (area === null || !(area > 0) || samplePoints.length < 3) return null;
  if (!bbox) bbox = bboxOf(samplePoints);
  return {
    area,
    signedArea: toNumber(loop.signedArea) ?? area,
    bbox,
    samplePoints,
    layer: extractLayerName(loop) || (typeof loop.layer === 'string' ? loop.layer.trim() : ''),
  };
}

function probePoints(loop) {
  const points = [];
  if (loop.samplePoints.length) points.push(loop.samplePoints[0]);
  if (loop.samplePoints.length > 1) {
    let sumX = 0;
    let sumY = 0;
    for (const point of loop.samplePoints) {
      sumX += point.x;
      sumY += point.y;
    }
    points.push({ x: sumX / loop.samplePoints.length, y: sumY / loop.samplePoints.length });
  }
  return points;
}

function loopInsideLoop(inner, outer) {
  const probes = probePoints(inner);
  for (const probe of probes) {
    if (pointInPolygon(probe, outer.samplePoints)) return true;
  }
  return false;
}

/**
 * Net area of a set of hatch loops using even-odd containment depth:
 * depth 0/2/4 → outer boundaries, depth 1/3/5 → holes.
 *
 * `options`: `{ unit: 'mm'|'cm'|'m', layer, bbox }`.
 * Returns `{ unit, scaleToSqm, grossAreaRaw, holeAreaRaw, netAreaRaw,
 * netAreaSqm, regions, warnings }`.
 */
export function computeNetArea(loops, options = {}) {
  const warnings = [];
  const rawUnit = options?.unit ?? 'mm';
  const unit = normalizeUnit(rawUnit);
  let scaleToSqm = UNIT_AREA_SCALE_TO_SQM[unit];
  if (scaleToSqm === undefined) {
    warnings.push(`unknown-unit:${String(rawUnit)}`);
    scaleToSqm = 1;
  }
  const layerFilter = normalizeLayerFilter(options?.layer);
  const bboxFilter = normalizeBbox(options?.bbox);

  const prepared = [];
  for (const loop of Array.isArray(loops) ? loops : []) {
    const normalized = prepareLoop(loop);
    if (!normalized) {
      warnings.push('skipped-degenerate-loop');
      continue;
    }
    prepared.push(normalized);
  }

  const filtered = prepared.filter((loop) => {
    if (layerFilter) {
      const layer = String(loop.layer ?? '').trim().toLowerCase();
      if (!layerFilter.has(layer)) return false;
    }
    if (bboxFilter) {
      if (!loop.bbox || !bboxesIntersect(loop.bbox, bboxFilter)) return false;
    }
    return true;
  });

  if (!filtered.length) warnings.push('no-loops-after-filter');

  const sorted = [...filtered].sort((a, b) => b.area - a.area);
  const regions = [];
  let grossAreaRaw = 0;
  let holeAreaRaw = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const loop = sorted[i];
    let depth = 0;
    let parentIndex = null;
    for (let j = 0; j < i; j += 1) {
      const outer = sorted[j];
      if (!(outer.area > loop.area)) continue;
      if (loopInsideLoop(loop, outer)) {
        depth += 1;
        parentIndex = j;
      }
    }
    const isHole = depth % 2 === 1;
    if (isHole) holeAreaRaw += loop.area;
    else grossAreaRaw += loop.area;
    regions.push({
      index: i,
      role: isHole ? 'hole' : 'outer',
      isHole,
      depth,
      parentIndex,
      areaRaw: loop.area,
      areaSqm: round(loop.area * scaleToSqm, 6),
      layer: loop.layer ?? '',
      bbox: loop.bbox,
    });
  }

  const netAreaRaw = grossAreaRaw - holeAreaRaw;
  return {
    unit,
    scaleToSqm,
    grossAreaRaw,
    holeAreaRaw,
    netAreaRaw,
    netAreaSqm: round(netAreaRaw * scaleToSqm, 6),
    regions,
    warnings,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. SVG marker overlay & best-effort PNG rasterisation                      */
/* -------------------------------------------------------------------------- */

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Parse a `"x,y:label;x2,y2"` marker argument into
 * `[{ x, y, label }, ...]`. Arrays / objects are normalised too; malformed
 * entries are skipped.
 */
export function parseMarkersArg(raw) {
  if (raw === undefined || raw === null) return [];
  const entries = Array.isArray(raw) ? raw : String(raw).split(';');
  const markers = [];
  for (const entry of entries) {
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'object') {
      const point = normalizePoint(entry);
      if (!point) continue;
      const label = entry.label ?? entry.text ?? entry.name ?? '';
      markers.push({ x: point.x, y: point.y, label: String(label).trim() });
      continue;
    }
    const text = String(entry).trim();
    if (!text) continue;
    const colon = text.indexOf(':');
    const head = colon >= 0 ? text.slice(0, colon) : text;
    const label = colon >= 0 ? text.slice(colon + 1).trim() : '';
    const parts = head.split(',').map((part) => part.trim()).filter((part) => part !== '');
    if (parts.length < 2) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    markers.push({ x, y, label });
  }
  return markers;
}

function parseLengthAttr(raw) {
  if (raw === undefined || raw === null) return null;
  const match = String(raw).trim().match(/^(-?\d*\.?\d+(?:[eE][-+]?\d+)?)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function resolveSvgBox(svgString) {
  const box = { minX: 0, minY: 0, width: 1000, height: 1000 };
  if (typeof svgString !== 'string') return box;
  const viewBoxMatch = svgString.match(/viewBox\s*=\s*["']([^"']+)["']/i);
  if (viewBoxMatch) {
    const numbers = viewBoxMatch[1].trim().split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n));
    if (numbers.length === 4 && numbers[2] > 0 && numbers[3] > 0) {
      return { minX: numbers[0], minY: numbers[1], width: numbers[2], height: numbers[3] };
    }
  }
  const widthMatch = svgString.match(/<svg[^>]*\swidth\s*=\s*["']([^"']+)["']/i);
  const heightMatch = svgString.match(/<svg[^>]*\sheight\s*=\s*["']([^"']+)["']/i);
  const width = widthMatch ? parseLengthAttr(widthMatch[1]) : null;
  const height = heightMatch ? parseLengthAttr(heightMatch[1]) : null;
  if (width && width > 0) box.width = width;
  if (height && height > 0) box.height = height;
  return box;
}

/**
 * Overlay adaptive cross-hair + ring + escaped text labels for `markers`
 * inside the SVG, right before `</svg>`. Returns a new SVG string (the input
 * is returned unchanged when it is not an SVG document or has no markers).
 */
export function injectSvgMarkers(svgString, markers) {
  if (typeof svgString !== 'string' || !svgString.trim()) return svgString;
  const list = parseMarkersArg(markers);
  if (!list.length) return svgString;
  const closeIndex = svgString.lastIndexOf('</svg>');
  if (closeIndex < 0) return svgString;

  const box = resolveSvgBox(svgString);
  const span = Math.max(box.width, box.height) || 1000;
  const radius = span * 0.014;
  const arm = radius * 1.8;
  const strokeWidth = Math.max(span * 0.0035, 0.5);
  const fontSize = span * 0.03;
  const color = '#e11d48';

  const parts = [
    `<g class="sa-markers" fill="none" stroke="${color}" stroke-width="${formatNumber(strokeWidth)}" `
    + `font-family="Helvetica,Arial,sans-serif" font-size="${formatNumber(fontSize)}" pointer-events="none">`,
  ];
  for (const marker of list) {
    const cx = formatNumber(marker.x);
    const cy = formatNumber(marker.y);
    parts.push(`<g class="sa-marker" data-x="${cx}" data-y="${cy}">`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${formatNumber(radius)}" />`);
    parts.push(
      `<line x1="${formatNumber(marker.x - arm)}" y1="${cy}" x2="${formatNumber(marker.x + arm)}" y2="${cy}" />`,
    );
    parts.push(
      `<line x1="${cx}" y1="${formatNumber(marker.y - arm)}" x2="${cx}" y2="${formatNumber(marker.y + arm)}" />`,
    );
    if (marker.label) {
      parts.push(
        `<text x="${formatNumber(marker.x + radius * 1.3)}" y="${formatNumber(marker.y - radius * 0.9)}" `
        + `fill="${color}" stroke="none" font-size="${formatNumber(fontSize)}">${escapeXml(marker.label)}</text>`,
      );
    }
    parts.push('</g>');
  }
  parts.push('</g>');
  return `${svgString.slice(0, closeIndex)}${parts.join('')}${svgString.slice(closeIndex)}`;
}

function pathToFileUrl(targetPath) {
  const normalized = String(targetPath).replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

function defaultFileExists(targetPath) {
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function defaultRunCommand(command, args, timeoutMs) {
  try {
    const result = spawnSync(command, args, {
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
    });
    return {
      ok: !result.error && result.status === 0,
      status: result.status,
      error: result.error ? String(result.error.message ?? result.error) : null,
    };
  } catch (error) {
    return { ok: false, status: null, error: String(error?.message ?? error) };
  }
}

function runOk(result) {
  if (result === true) return true;
  if (!result || typeof result !== 'object') return false;
  if (result.ok === true || result.success === true) return true;
  if (typeof result.status === 'number' && result.status === 0) return true;
  return false;
}

function chromeCandidates(platform, env) {
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA ?? '';
    const programFiles = env?.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = env?.['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const list = [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    if (localAppData) list.unshift(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    list.push('chrome', 'chrome.exe', 'chromium', 'chromium.exe', 'msedge', 'msedge.exe');
    return list;
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'google-chrome',
      'chromium',
    ];
  }
  return [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

const CAIROSVG_SCRIPT = 'import cairosvg, sys; cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2])';

/**
 * Best-effort SVG → PNG rasterisation by probing optional host renderers in
 * order: `rsvg-convert`, Python `cairosvg`, then headless
 * Chrome/Chromium/Edge. Everything is injectable through `deps` for tests:
 *
 *   deps = { run, fileExists, platform, env, timeoutMs,
 *            rsvgConvert, pythonCandidates, chromeCandidates,
 *            width, height, installHint }
 *
 * Returns `{ ok: true, renderer, pngPath }` or
 * `{ ok: false, renderer: null, reason, installHint }` (plus an `attempts`
 * audit trail in both cases).
 */
export function tryRasterizeSvgToPng(svgPath, pngPath, deps = {}) {
  const fileExists = typeof deps?.fileExists === 'function' ? deps.fileExists : defaultFileExists;
  const timeoutMs = toNumber(deps?.timeoutMs) ?? 30000;
  const run = typeof deps?.run === 'function' ? deps.run : (command, args) => defaultRunCommand(command, args, timeoutMs);
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  const installHint = deps?.installHint
    ?? 'Install librsvg (rsvg-convert) or Python cairosvg (pip install cairosvg), or run on a host with Chrome/Chromium/Edge installed.';
  const attempts = [];
  const pngReady = () => fileExists(pngPath);

  if (!svgPath || !fileExists(svgPath)) {
    return {
      ok: false,
      renderer: null,
      reason: `svg-not-found:${String(svgPath)}`,
      installHint,
      attempts,
    };
  }
  if (!pngPath) {
    return {
      ok: false,
      renderer: null,
      reason: 'png-path-missing',
      installHint,
      attempts,
    };
  }

  const success = (renderer) => ({ ok: true, renderer, pngPath, attempts });
  const attempt = (renderer, command, args) => {
    let result;
    try {
      result = run(command, args);
    } catch (error) {
      result = { ok: false, error: String(error?.message ?? error) };
    }
    const ok = runOk(result) && pngReady();
    attempts.push({
      renderer,
      command: [command, ...args].join(' '),
      ok,
      error: ok ? null : (result?.error ?? (runOk(result) ? 'output-missing' : 'command-failed')),
    });
    return ok;
  };

  // 1. rsvg-convert
  const rsvg = deps?.rsvgConvert ?? 'rsvg-convert';
  if (attempt('rsvg-convert', rsvg, [svgPath, '-o', pngPath])) return success('rsvg-convert');

  // 2. Python cairosvg
  const pythonCandidates = Array.isArray(deps?.pythonCandidates) ? deps.pythonCandidates : ['python3', 'python', 'py'];
  for (const python of pythonCandidates) {
    if (attempt('cairosvg', python, ['-c', CAIROSVG_SCRIPT, svgPath, pngPath])) return success('cairosvg');
  }

  // 3. headless Chrome / Chromium / Edge
  let width = toNumber(deps?.width) ?? 1200;
  let height = toNumber(deps?.height) ?? 900;
  if ((!deps?.width || !deps?.height) && fileExists(svgPath)) {
    try {
      const box = resolveSvgBox(fs.readFileSync(svgPath, 'utf8'));
      if (!deps?.width && box.width > 0) width = Math.round(box.width);
      if (!deps?.height && box.height > 0) height = Math.round(box.height);
    } catch {
      // keep defaults
    }
  }
  const url = pathToFileUrl(svgPath);
  const browserList = Array.isArray(deps?.chromeCandidates) ? deps.chromeCandidates : chromeCandidates(platform, env);
  for (const browser of browserList) {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--window-size=${width},${height}`,
      `--screenshot=${pngPath}`,
      url,
    ];
    if (attempt('chrome-headless', browser, args)) return success('chrome-headless');
  }

  const lastError = [...attempts].reverse().find((item) => item.error)?.error ?? 'no renderer produced output';
  return {
    ok: false,
    renderer: null,
    reason: `no-svg-rasterizer-available (${lastError})`,
    installHint,
    attempts,
  };
}
