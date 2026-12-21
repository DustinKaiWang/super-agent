import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UNIT_AREA_SCALE_TO_SQM,
  extractPlainText,
  classifyEntitySpace,
  extractLeaderArrowTip,
  findNearestLeaderTip,
  extractViewports,
  mapPaperPointToModel,
  computePolylineLoopArea,
  extractHatchLoops,
  pointInPolygon,
  computeNetArea,
  parseMarkersArg,
  injectSvgMarkers,
  tryRasterizeSvgToPng,
} from './_cad-geometry.mjs';

/* -------------------------------------------------------------------------- */
/* 1. text & entity normalisation                                             */
/* -------------------------------------------------------------------------- */

test('extractPlainText flattens strings, nested text wrappers and arrays', () => {
  assert.equal(extractPlainText('  hello   world '), 'hello world');
  assert.equal(extractPlainText({ text: 'PLAN-A' }), 'PLAN-A');
  assert.equal(extractPlainText({ text: { value: 'NESTED' } }), 'NESTED');
  assert.equal(extractPlainText({ string: { text: '  deep  ' } }), 'deep');
  assert.equal(extractPlainText([{ text: 'A-1' }, { value: 'KITCHEN' }]), 'A-1 KITCHEN');
  assert.equal(extractPlainText(42), '42');
  assert.equal(extractPlainText(null), '');
  assert.equal(extractPlainText(undefined), '');
  assert.equal(extractPlainText({}), '');
  // cycle-safe
  const cyclic = { text: 'LOOP' };
  cyclic.self = cyclic;
  assert.equal(extractPlainText(cyclic), 'LOOP');
});

test('classifyEntitySpace recognises every paper-space hint and defaults to model', () => {
  assert.equal(classifyEntitySpace({ type: 'TEXT', inPaperSpace: true }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', space: 'paper' }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', paperSpace: 1 }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', code67: 1 }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', '67': 1 }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', groups: { 67: 1 } }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', ownerBlockRecord: '*Paper_Space0' }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', owner: { name: 'PAPER_SPACE' } }), 'paper');
  assert.equal(classifyEntitySpace({ type: 'TEXT', inPaperSpace: false }), 'model');
  assert.equal(classifyEntitySpace({ type: 'TEXT', code67: 0 }), 'model');
  assert.equal(classifyEntitySpace({ type: 'TEXT', space: 'model' }), 'model');
  assert.equal(classifyEntitySpace({ type: 'TEXT', ownerBlockRecord: '*Model_Space' }), 'model');
  assert.equal(classifyEntitySpace({ type: 'LINE' }), 'model');
  assert.equal(classifyEntitySpace(null), 'model');
});

test('extractLeaderArrowTip handles LIBREDWG / DXF leader shapes', () => {
  const dxfLeader = {
    type: 'LEADER',
    layer: { name: 'LEADER_LAYER' },
    inPaperSpace: true,
    vertices: [
      { x: 100, y: 200 },
      { x: 300, y: 250 },
      { x: 500, y: 250 },
    ],
  };
  const dxfTip = extractLeaderArrowTip(dxfLeader);
  assert.deepEqual(dxfTip.arrowTip, { x: 100, y: 200 });
  assert.equal(dxfTip.vertices.length, 3);
  assert.equal(dxfTip.layer, 'LEADER_LAYER');
  assert.equal(dxfTip.space, 'paper');

  const mleader = {
    type: 'MULTILEADER',
    layer: 'MLEADER',
    leaderLines: [
      { vertices: [{ x: 10, y: 20 }, { x: 30, y: 40 }] },
    ],
  };
  const mleaderTip = extractLeaderArrowTip(mleader);
  assert.deepEqual(mleaderTip.arrowTip, { x: 10, y: 20 });
  assert.equal(mleaderTip.space, 'model');

  const mleaderNested = {
    type: 'MLEADER',
    leaders: [{ points: [[7, 8], [9, 9]] }],
  };
  assert.deepEqual(extractLeaderArrowTip(mleaderNested).arrowTip, { x: 7, y: 8 });

  const explicitTip = {
    type: 'MLEADER',
    arrowTip: { x: 999, y: 888 },
    vertices: [{ x: 1, y: 2 }, { x: 3, y: 4 }],
  };
  assert.deepEqual(extractLeaderArrowTip(explicitTip).arrowTip, { x: 999, y: 888 });

  assert.equal(extractLeaderArrowTip({ type: 'LEADER', vertices: [] }), null);
  assert.equal(extractLeaderArrowTip({ type: 'LEADER' }), null);
  assert.equal(extractLeaderArrowTip(null), null);
});

test('findNearestLeaderTip picks the closest tip within maxDist and matching space', () => {
  const leaders = [
    { arrowTip: { x: 0, y: 0 }, layer: 'A', space: 'model' },
    { arrowTip: { x: 100, y: 0 }, layer: 'B', space: 'model' },
    { arrowTip: { x: 5, y: 5 }, layer: 'PAPER', space: 'paper' },
  ];
  const nearest = findNearestLeaderTip({ x: 90, y: 5 }, leaders);
  assert.ok(nearest);
  assert.deepEqual(nearest.arrowTip, { x: 100, y: 0 });
  assert.equal(nearest.layer, 'B');
  assert.ok(Math.abs(nearest.distance - Math.hypot(10, 5)) < 1e-9);

  // paper-space point only matches paper-space leaders
  const paperNearest = findNearestLeaderTip({ x: 0, y: 0, space: 'paper' }, leaders);
  assert.ok(paperNearest);
  assert.equal(paperNearest.layer, 'PAPER');

  // distance ceiling: nearest tip is ~1345 away, so a 2000 cap still matches
  const capped = findNearestLeaderTip({ x: 1000, y: 1000 }, leaders, 2000);
  assert.ok(capped);
  assert.equal(capped.layer, 'B');
  assert.equal(findNearestLeaderTip({ x: 1000, y: 1000 }, leaders, 10), null);
  assert.equal(findNearestLeaderTip({ x: 9000, y: 9000 }, leaders, 2000), null);
  assert.equal(findNearestLeaderTip(null, leaders), null);
  assert.equal(findNearestLeaderTip({ x: 0, y: 0 }, []), null);

  // raw leader entities are normalised on the fly
  const raw = [{ type: 'LEADER', layer: 'RAW', vertices: [{ x: 50, y: 50 }, { x: 60, y: 60 }] }];
  const rawNearest = findNearestLeaderTip({ x: 52, y: 51 }, raw);
  assert.equal(rawNearest.layer, 'RAW');
  assert.deepEqual(rawNearest.arrowTip, { x: 50, y: 50 });
});

/* -------------------------------------------------------------------------- */
/* 2. viewports & paper → model mapping                                       */
/* -------------------------------------------------------------------------- */

function buildViewportEntities() {
  return [
    {
      type: 'VIEWPORT',
      id: 1,
      number: 1,
      status: 1,
      layout: 'Layout1',
      paperCenter: { x: 200, y: 150 },
      paperWidth: 420,
      paperHeight: 297,
      viewCenter: { x: 0, y: 0 },
      viewHeight: 0,
      twistAngle: 0,
    },
    {
      type: 'VIEWPORT',
      id: 7,
      layout: 'Layout1',
      paperCenter: { x: 250, y: 200 },
      paperWidth: 500,
      paperHeight: 400,
      viewCenter: { x: 10000, y: 5000 },
      viewTarget: { x: 0, y: 0 },
      viewHeight: 4000,
      twistAngle: 0,
    },
    {
      type: 'VIEWPORT',
      id: 8,
      layout: 'Layout1',
      paperCenter: { x: 50, y: 50 },
      paperWidth: 100,
      paperHeight: 80,
      viewCenter: { x: 1000, y: 1000 },
      viewTarget: { x: 0, y: 0 },
      viewHeight: 400,
      twistAngle: 0,
    },
    { type: 'LINE', layer: 'MISC' },
  ];
}

test('extractViewports normalises fields and flags the overall paper viewport', () => {
  const viewports = extractViewports(buildViewportEntities());
  assert.equal(viewports.length, 3);

  const overall = viewports.find((vp) => vp.id === 1);
  assert.equal(overall.isOverallPaperViewport, true);
  assert.equal(overall.scale, null, 'viewHeight 0 must not produce a scale');
  assert.deepEqual(overall.paperBbox, { minX: -10, minY: 1.5, maxX: 410, maxY: 298.5 });

  const main = viewports.find((vp) => vp.id === 7);
  assert.equal(main.isOverallPaperViewport, false);
  assert.equal(main.scale, 0.1);
  assert.equal(main.layout, 'Layout1');
  assert.deepEqual(main.viewCenter, { x: 10000, y: 5000 });
  assert.deepEqual(main.viewTarget, { x: 0, y: 0 });

  const small = viewports.find((vp) => vp.id === 8);
  assert.equal(small.scale, 0.2);

  assert.deepEqual(extractViewports(null), []);
  assert.deepEqual(extractViewports([null, 42]), []);
  // number === 1 / status === 1 also mark the overall viewport
  const byNumber = extractViewports([{ type: 'VIEWPORT', number: 1 }])[0];
  assert.equal(byNumber.isOverallPaperViewport, true);
  const byStatus = extractViewports([{ type: 'VIEWPORT', status: 1 }])[0];
  assert.equal(byStatus.isOverallPaperViewport, true);
});

function computePaperBox(viewports, id) {
  return viewports.find((vp) => vp.id === id).paperBbox;
}

test('mapPaperPointToModel scales, offsets, inverse-rotates and reports misses', () => {
  const viewports = extractViewports(buildViewportEntities());

  // paper centre → view centre + target
  const atCenter = mapPaperPointToModel({ x: 250, y: 200 }, viewports);
  assert.equal(atCenter.matched, true);
  assert.equal(atCenter.viewport.id, 7);
  assert.deepEqual(atCenter.modelPoint, { x: 10000, y: 5000 });

  // offset by (100,100) paper units, scale 0.1, no twist
  const offsetPoint = mapPaperPointToModel({ x: 350, y: 300 }, viewports);
  assert.equal(offsetPoint.matched, true);
  assert.ok(Math.abs(offsetPoint.modelPoint.x - 11000) < 1e-6);
  assert.ok(Math.abs(offsetPoint.modelPoint.y - 6000) < 1e-6);

  // inside the smaller viewport (bbox 0..100 x 10..90, scale 0.2) → smallest area wins
  assert.deepEqual(computePaperBox(viewports, 8), { minX: 0, minY: 10, maxX: 100, maxY: 90 });
  const smallPoint = mapPaperPointToModel({ x: 60, y: 40 }, viewports);
  assert.equal(smallPoint.matched, true);
  assert.equal(smallPoint.viewport.id, 8);
  assert.ok(Math.abs(smallPoint.modelPoint.x - 1050) < 1e-6, 'x ' + smallPoint.modelPoint.x);
  assert.ok(Math.abs(smallPoint.modelPoint.y - 950) < 1e-6, 'y ' + smallPoint.modelPoint.y);

  // outside every non-overall viewport → miss (overall viewport is skipped)
  const miss = mapPaperPointToModel({ x: -500, y: -500 }, viewports);
  assert.deepEqual(miss, { matched: false, viewport: null, modelPoint: null });
  assert.equal(mapPaperPointToModel(null, viewports).matched, false);

  // only the overall viewport present → miss
  const overallOnly = viewports.filter((vp) => vp.isOverallPaperViewport);
  assert.equal(mapPaperPointToModel({ x: 200, y: 150 }, overallOnly).matched, false);
});

test('mapPaperPointToModel applies the inverse 90° twist rotation', () => {
  const twisted = extractViewports([
    {
      type: 'VIEWPORT',
      id: 9,
      paperCenter: { x: 250, y: 200 },
      paperWidth: 500,
      paperHeight: 400,
      viewCenter: { x: 10000, y: 5000 },
      viewTarget: { x: 1000, y: -1000 },
      viewHeight: 4000,
      twistAngle: 90,
    },
  ]);
  assert.equal(twisted[0].scale, 0.1);

  // centre stays put
  const center = mapPaperPointToModel({ x: 250, y: 200 }, twisted);
  assert.equal(center.matched, true);
  assert.ok(Math.abs(center.modelPoint.x - 11000) < 1e-6);
  assert.ok(Math.abs(center.modelPoint.y - 4000) < 1e-6);

  // (350,300) → scaled (1000,1000) → inverse -90° rotation → (1000,-1000)
  const rotated = mapPaperPointToModel({ x: 350, y: 300 }, twisted);
  assert.equal(rotated.matched, true);
  assert.ok(Math.abs(rotated.modelPoint.x - 12000) < 1e-6);
  assert.ok(Math.abs(rotated.modelPoint.y - 3000) < 1e-6);
});

/* -------------------------------------------------------------------------- */
/* 3. bulge loops, hatch boundaries and net area                              */
/* -------------------------------------------------------------------------- */

test('computePolylineLoopArea matches πR²/2 for a R=1000mm semicircle (bulge 1)', () => {
  const expected = (Math.PI * 1000 * 1000) / 2;
  const loop = computePolylineLoopArea(
    [{ x: 0, y: 0, bulge: 1 }, { x: 2000, y: 0 }],
    true,
  );
  assert.ok(Math.abs(loop.area - expected) < 1e-4, `area ${loop.area} vs ${expected}`);
  assert.ok(Math.abs(loop.signedArea - expected) < 1e-4);
  assert.deepEqual(loop.bbox, { minX: 0, minY: -1000, maxX: 2000, maxY: 0 });
  assert.ok(loop.samplePoints.length > 10, 'arc must be discretised for point-in-polygon tests');

  // negative bulge → same magnitude, opposite winding
  const negative = computePolylineLoopArea([{ x: 0, y: 0, bulge: -1 }, { x: 2000, y: 0 }], true);
  assert.ok(Math.abs(negative.area - expected) < 1e-4);
  assert.ok(Math.abs(negative.signedArea + expected) < 1e-4);
  assert.deepEqual(negative.bbox, { minX: 0, minY: 0, maxX: 2000, maxY: 1000 });
});

test('computePolylineLoopArea handles a concave negative-bulge edge consistently with sampling', () => {
  const square = [
    { x: 0, y: 0, bulge: 0 },
    { x: 1000, y: 0, bulge: 0 },
    { x: 1000, y: 1000, bulge: 0 },
    { x: 0, y: 1000, bulge: 0 },
  ];
  const plain = computePolylineLoopArea(square, true);
  assert.ok(Math.abs(plain.area - 1e6) < 1e-6);
  assert.ok(plain.signedArea > 0);

  const concaveVertices = square.map((v, i) => (i === 1 ? { ...v, bulge: -0.5 } : v));
  const concave = computePolylineLoopArea(concaveVertices, true);

  // analytic bow: θ = 4·atan(0.5), R = c/(2·sin(θ/2)) = 625, bow = ½R²(θ−sinθ)
  const theta = 4 * Math.atan(0.5);
  const radius = 1000 / (2 * Math.sin(theta / 2));
  const bow = 0.5 * radius * radius * (theta - Math.sin(theta));
  assert.ok(Math.abs(concave.area - (1e6 - bow)) < 1e-6, `concave area ${concave.area}`);
  assert.ok(concave.area < plain.area);

  // the discretised sample ring must agree with the analytic signed area
  let shoelace = 0;
  const pts = concave.samplePoints;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    shoelace += 0.5 * (a.x * b.y - b.x * a.y);
  }
  assert.ok(Math.abs(shoelace - concave.signedArea) / concave.area < 5e-3, `sample shoelace ${shoelace}`);

  // degenerate inputs
  assert.deepEqual(computePolylineLoopArea([], true), { signedArea: 0, area: 0, bbox: null, samplePoints: [] });
  assert.equal(computePolylineLoopArea([{ x: 1, y: 1 }], true).area, 0);
  assert.equal(computePolylineLoopArea(null, true).area, 0);
});

test('extractHatchLoops reads libredwg polyline paths and DXF edge lists', () => {
  // libredwg style: paths[].vertices with bulge
  const libredwgHatch = {
    type: 'HATCH',
    layer: { name: 'AREA-1' },
    paths: [
      {
        vertices: [
          { x: 0, y: 0 },
          { x: 2000, y: 0 },
          { x: 2000, y: 2000 },
          { x: 0, y: 2000 },
        ],
      },
      {
        vertices: [
          { x: 500, y: 500 },
          { x: 1500, y: 500 },
          { x: 1500, y: 1500 },
          { x: 500, y: 1500 },
        ],
      },
    ],
  };
  const libredwgLoops = extractHatchLoops(libredwgHatch);
  assert.equal(libredwgLoops.length, 2);
  assert.ok(Math.abs(libredwgLoops[0].area - 4e6) < 1e-6);
  assert.ok(Math.abs(libredwgLoops[1].area - 1e6) < 1e-6);
  assert.equal(libredwgLoops[0].layer, 'AREA-1');
  assert.ok(libredwgLoops[0].samplePoints.length >= 4);
  assert.deepEqual(libredwgLoops[0].bbox, { minX: 0, minY: 0, maxX: 2000, maxY: 2000 });

  // DXF style: boundaryPaths[].edges with line / arc / circle
  const dxfHatch = {
    type: 'HATCH',
    layer: 'ZONE',
    boundaryPaths: [
      {
        edges: [
          { type: 'line', start: { x: 0, y: 0 }, end: { x: 1000, y: 0 } },
          { type: 'line', start: { x: 1000, y: 0 }, end: { x: 1000, y: 1000 } },
          { type: 'line', start: { x: 1000, y: 1000 }, end: { x: 0, y: 1000 } },
          { type: 'line', start: { x: 0, y: 1000 }, end: { x: 0, y: 0 } },
        ],
      },
      {
        edges: [
          { type: 2, center: { x: 500, y: 500 }, radius: 500, startAngle: 0, endAngle: 180 },
        ],
      },
    ],
  };
  const dxfLoops = extractHatchLoops(dxfHatch);
  assert.equal(dxfLoops.length, 2);
  assert.ok(Math.abs(dxfLoops[0].area - 1e6) < 1e-6);
  // arc edge from (1000,500) to (0,500) CCW = upper semicircle contained in the square
  assert.ok(Math.abs(dxfLoops[1].area - (Math.PI * 250000) / 2) < 1e-4, `arc loop ${dxfLoops[1].area}`);

  // circle edge + bulge-carrying polyline path (bulges array form)
  const circleHatch = {
    type: 'HATCH',
    layer: 'CIRC',
    paths: [
      { edges: [{ kind: 'circle', center: [0, 0], radius: 100 }] },
      { vertices: [[0, 0], [1000, 0]], bulges: [1, 0] },
    ],
  };
  const circleLoops = extractHatchLoops(circleHatch);
  assert.equal(circleLoops.length, 2);
  assert.ok(Math.abs(circleLoops[0].area - Math.PI * 10000) < 1e-6);
  // bulges array on a 1000-long chord with bulge 1 → semicircle of R = 500
  assert.ok(Math.abs(circleLoops[1].area - (Math.PI * 250000) / 2) < 1e-4, 'bulge loop ' + circleLoops[1].area);

  assert.deepEqual(extractHatchLoops(null), []);
  assert.deepEqual(extractHatchLoops({ type: 'HATCH', paths: [] }), []);
});

test('pointInPolygon uses even-odd ray casting and treats boundary points as inside', () => {
  const square = [
    { x: 0, y: 0 },
    { x: 1000, y: 0 },
    { x: 1000, y: 1000 },
    { x: 0, y: 1000 },
  ];
  assert.equal(pointInPolygon({ x: 500, y: 500 }, square), true);
  assert.equal(pointInPolygon({ x: 1500, y: 500 }, square), false);
  assert.equal(pointInPolygon({ x: 0, y: 0 }, square), true, 'vertex counts as inside');
  assert.equal(pointInPolygon({ x: 500, y: 0 }, square), true, 'edge counts as inside');
  assert.equal(pointInPolygon({ x: -1, y: 500 }, square), false);
  // loop object form
  assert.equal(pointInPolygon({ x: 500, y: 500 }, { samplePoints: square }), true);
  assert.equal(pointInPolygon({ x: 500, y: 500 }, null), false);
  assert.equal(pointInPolygon(null, square), false);
});

test('computeNetArea subtracts an inner ring (回字形 2000² − 1000² = 3.0000 m²)', () => {
  const loops = [
    {
      vertices: [
        { x: 0, y: 0 },
        { x: 2000, y: 0 },
        { x: 2000, y: 2000 },
        { x: 0, y: 2000 },
      ],
      layer: 'WALL',
    },
    {
      vertices: [
        { x: 500, y: 500 },
        { x: 1500, y: 500 },
        { x: 1500, y: 1500 },
        { x: 500, y: 1500 },
      ],
      layer: 'WALL',
    },
  ];
  const result = computeNetArea(loops);
  assert.equal(result.unit, 'mm');
  assert.equal(result.scaleToSqm, 1e-6);
  assert.ok(Math.abs(result.grossAreaRaw - 4e6) < 1e-6);
  assert.ok(Math.abs(result.holeAreaRaw - 1e6) < 1e-6);
  assert.ok(Math.abs(result.netAreaRaw - 3e6) < 1e-6);
  assert.equal(result.netAreaSqm, 3, 'net area must be exactly 3.0000 m²');
  assert.equal(result.regions.length, 2);
  assert.equal(result.regions[0].role, 'outer');
  assert.equal(result.regions[0].isHole, false);
  assert.equal(result.regions[1].role, 'hole');
  assert.equal(result.regions[1].isHole, true);
  assert.equal(result.regions[1].depth, 1);
  assert.equal(result.regions[1].parentIndex, 0);
  assert.equal(result.regions[1].areaSqm, 1);

  // unit conversions
  assert.equal(computeNetArea(loops, { unit: 'cm' }).netAreaSqm, 300);
  assert.equal(computeNetArea(loops, { unit: 'm' }).netAreaSqm, 3e6);
  assert.equal(computeNetArea(loops, { unit: 'yards' }).scaleToSqm, 1);
  assert.ok(computeNetArea(loops, { unit: 'yards' }).warnings.includes('unknown-unit:yards'));
  assert.deepEqual(
    { mm: UNIT_AREA_SCALE_TO_SQM.mm, cm: UNIT_AREA_SCALE_TO_SQM.cm, m: UNIT_AREA_SCALE_TO_SQM.m },
    { mm: 1e-6, cm: 1e-4, m: 1 },
  );

  // island inside the hole counts as an outer region again (even-odd depth 2)
  const island = {
    vertices: [
      { x: 900, y: 900 },
      { x: 1100, y: 900 },
      { x: 1100, y: 1100 },
      { x: 900, y: 1100 },
    ],
    layer: 'WALL',
  };
  const islandResult = computeNetArea([...loops, island]);
  assert.equal(islandResult.regions.find((r) => r.depth === 2).isHole, false);
  assert.ok(Math.abs(islandResult.netAreaRaw - (3e6 + 40000)) < 1e-6);
});

test('computeNetArea feeds from extractHatchLoops and honours layer / bbox filters', () => {
  const hatch = {
    type: 'HATCH',
    layer: { name: 'ROOM' },
    paths: [
      { vertices: [{ x: 0, y: 0 }, { x: 2000, y: 0 }, { x: 2000, y: 2000 }, { x: 0, y: 2000 }] },
      { vertices: [{ x: 500, y: 500 }, { x: 1500, y: 500 }, { x: 1500, y: 1500 }, { x: 500, y: 1500 }] },
    ],
  };
  const loops = extractHatchLoops(hatch);
  const net = computeNetArea(loops, { unit: 'mm' });
  assert.equal(net.netAreaSqm, 3);
  assert.equal(net.warnings.length, 0);

  // layer filter keeps everything, a foreign layer keeps nothing
  assert.equal(computeNetArea(loops, { layer: 'room' }).netAreaSqm, 3);
  assert.equal(computeNetArea(loops, { layer: 'wall' }).regions.length, 0);
  assert.ok(computeNetArea(loops, { layer: 'wall' }).warnings.includes('no-loops-after-filter'));

  // bbox filter excludes loops outside the window
  assert.equal(computeNetArea(loops, { bbox: '5000,5000,6000,6000' }).regions.length, 0);
  // bbox filter is an intersection test: the inner ring (500..1500) is dropped
  const windowed = computeNetArea(loops, { bbox: { minX: -100, minY: -100, maxX: 100, maxY: 100 } });
  assert.equal(windowed.regions.length, 1);
  assert.equal(windowed.regions[0].role, 'outer');
  assert.equal(windowed.netAreaSqm, 4);

  // degenerate loops are skipped with a warning, mixed raw/scalar loops accepted
  const dirty = [
    ...loops,
    { vertices: [{ x: 0, y: 0 }, { x: 0, y: 0 }] },
    null,
    [[10000, 10000], [11000, 10000], [11000, 11000], [10000, 11000]],
  ];
  const dirtyNet = computeNetArea(dirty);
  assert.ok(dirtyNet.warnings.includes('skipped-degenerate-loop'));
  assert.ok(Math.abs(dirtyNet.netAreaRaw - (3e6 + 1e6)) < 1e-6, `dirty net ${dirtyNet.netAreaRaw}`);

  assert.equal(computeNetArea([], {}).netAreaRaw, 0);
  assert.ok(computeNetArea([]).warnings.includes('no-loops-after-filter'));
});

/* -------------------------------------------------------------------------- */
/* 4. SVG markers & rasterisation                                             */
/* -------------------------------------------------------------------------- */

test('parseMarkersArg parses the x,y:label;x2,y2 grammar defensively', () => {
  const parsed = parseMarkersArg('10,20:厨房;30,40;50.5,-60.25: 卫浴 A ');
  assert.deepEqual(parsed, [
    { x: 10, y: 20, label: '厨房' },
    { x: 30, y: 40, label: '' },
    { x: 50.5, y: -60.25, label: '卫浴 A' },
  ]);
  // malformed entries are dropped, empty input → []
  assert.deepEqual(parseMarkersArg('10;foo,bar;20,30'), [{ x: 20, y: 30, label: '' }]);
  assert.deepEqual(parseMarkersArg(''), []);
  assert.deepEqual(parseMarkersArg(undefined), []);
  // array / object inputs are normalised
  assert.deepEqual(
    parseMarkersArg([{ x: 1, y: 2, label: 'A' }, [3, 4]]),
    [{ x: 1, y: 2, label: 'A' }, { x: 3, y: 4, label: '' }],
  );
});

test('injectSvgMarkers overlays cross-hair, ring and XML-escaped labels', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 800"><rect width="1000" height="800"/></svg>';
  const marked = injectSvgMarkers(svg, '500,400:Room <A&B> "x";100,50');

  assert.ok(marked.indexOf('<g class="sa-markers"') > 0);
  assert.ok(marked.endsWith('</svg>'));
  assert.equal((marked.match(/class="sa-marker"/g) ?? []).length, 2);
  assert.ok(marked.includes('class="sa-markers" fill="none" stroke="#e11d48"'));
  assert.ok(marked.includes('<circle cx="500" cy="400"'), 'ring present');
  assert.ok(marked.includes('r="14"'), 'adaptive ring radius from the 1000-unit viewBox');
  assert.ok(marked.includes('x1="474.8"') && marked.includes('x2="525.2"'), 'adaptive cross-hair arm');
  assert.ok(marked.includes('y1="374.8"') && marked.includes('y2="425.2"'), 'adaptive cross-hair arm (y)');
  assert.ok(marked.includes('Room &lt;A&amp;B&gt; &quot;x&quot;'), 'label must be XML escaped');
  assert.equal(marked.includes('<A&B>'), false, 'raw label must never leak into the SVG');
  assert.ok(marked.includes('data-x="100" data-y="50"'));
  // only the closing tag is patched: content before </svg> is preserved
  assert.ok(marked.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 800"><rect width="1000" height="800"/>'));

  // width/height fallback sizing when no viewBox
  const noViewBox = '<svg width="200mm" height="100mm"></svg>';
  const sized = injectSvgMarkers(noViewBox, '100,50');
  assert.ok(sized.includes('<circle cx="100" cy="50"'));
  // span = max(200, 100) = 200 → ring radius 200 * 0.014 = 2.8
  assert.ok(sized.includes('r="2.8"'), 'adaptive radius from width/height fallback');

  // non-SVG / marker-less input is returned untouched
  assert.equal(injectSvgMarkers('not an svg', '1,2'), 'not an svg');
  assert.equal(injectSvgMarkers(svg, ''), svg);
  assert.equal(injectSvgMarkers(svg, []), svg);
  assert.equal(injectSvgMarkers(svg, 'bogus'), svg);
  assert.equal(injectSvgMarkers(null, '1,2'), null);
});

/**
 * Build injectable rasteriser deps. state.produced models the renderer writing
 * the PNG; a custom run() may flip it through state.
 */
function rasterDeps(overrides = {}, producedByDefault = true) {
  const state = { produced: producedByDefault, calls: [] };
  const deps = {
    platform: 'linux',
    timeoutMs: 5000,
    rsvgConvert: 'rsvg-convert',
    pythonCandidates: ['python3', 'python'],
    chromeCandidates: ['google-chrome', '/usr/bin/chromium'],
    width: 800,
    height: 600,
    fileExists: (target) => (target === '/tmp/out.png' ? state.produced : true),
    run: (command, args) => {
      state.calls.push([command, ...args]);
      state.produced = true;
      return { ok: true, status: 0 };
    },
    ...overrides,
  };
  return { deps, state };
}

test('tryRasterizeSvgToPng reports the rsvg-convert renderer on success', () => {
  const { deps, state } = rasterDeps();
  const result = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', deps);
  assert.equal(result.ok, true);
  assert.equal(result.renderer, 'rsvg-convert');
  assert.equal(result.pngPath, '/tmp/out.png');
  assert.equal(result.attempts.length, 1);
  assert.deepEqual(state.calls[0], ['rsvg-convert', '/tmp/in.svg', '-o', '/tmp/out.png']);
});

test('tryRasterizeSvgToPng falls back to python cairosvg then headless chrome', () => {
  const pyRun = (command, args) => {
    if (command === 'rsvg-convert') return { ok: false, status: 127, error: 'ENOENT' };
    if (command === 'python3') {
      assert.ok(args[0] === '-c' && args[1].includes('cairosvg'), 'cairosvg invocation expected');
      assert.deepEqual(args.slice(2), ['/tmp/in.svg', '/tmp/out.png']);
      return { ok: true, status: 0 };
    }
    return { ok: false, status: 1 };
  };
  const { deps: pyDeps } = rasterDeps({ run: pyRun });
  const pyResult = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', pyDeps);
  assert.equal(pyResult.ok, true);
  assert.equal(pyResult.renderer, 'cairosvg');
  assert.equal(pyResult.attempts.length, 2);
  assert.equal(pyResult.attempts[1].renderer, 'cairosvg');

  // everything except headless chrome fails
  const chromeRun = (command, args) => {
    if (command !== '/usr/bin/chromium') return { ok: false, status: 127, error: 'ENOENT' };
    assert.ok(args.includes('--headless=new'));
    assert.ok(args.some((arg) => arg.startsWith('--screenshot=/tmp/out.png')));
    assert.ok(args.some((arg) => arg.includes('file://') && arg.includes('/tmp/in.svg')));
    assert.ok(args.includes('--window-size=800,600'));
    return { ok: true, status: 0 };
  };
  const { deps: chromeDeps } = rasterDeps({ run: chromeRun });
  const chromeResult = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', chromeDeps);
  assert.equal(chromeResult.ok, true);
  assert.equal(chromeResult.renderer, 'chrome-headless');
  // rsvg + 2 python candidates + 2 chrome candidates (google-chrome, /usr/bin/chromium)
  assert.equal(chromeResult.attempts.length, 5);
  assert.deepEqual(
    chromeResult.attempts.map((attempt) => attempt.renderer),
    ['rsvg-convert', 'cairosvg', 'cairosvg', 'chrome-headless', 'chrome-headless'],
  );
  assert.equal(chromeResult.attempts[4].ok, true);
});

test('tryRasterizeSvgToPng degrades gracefully when no renderer is available', () => {
  const { deps, state } = rasterDeps({
    run: (command, args) => {
      state.calls.push([command, ...args]);
      return { ok: false, status: 127, error: 'ENOENT' };
    },
    installHint: 'apt install librsvg2-bin',
  }, false);
  const result = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', deps);
  assert.equal(result.ok, false);
  assert.equal(result.renderer, null);
  assert.equal(result.pngPath, undefined);
  assert.equal(result.installHint, 'apt install librsvg2-bin');
  assert.match(result.reason, /no-svg-rasterizer-available/);
  assert.equal(result.attempts.length, 1 + 2 + 2, 'rsvg + 2 python + 2 chrome candidates were probed');
  assert.ok(result.attempts.every((attempt) => attempt.ok === false && attempt.error));

  // a renderer that "succeeds" without writing the PNG must not be trusted
  const silentFail = rasterDeps({
    run: () => ({ ok: true, status: 0 }),
  }, false);
  const silent = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', silentFail.deps);
  assert.equal(silent.ok, false);
  assert.equal(silent.attempts[0].error, 'output-missing');

  // missing SVG file short-circuits before probing any renderer
  const missing = tryRasterizeSvgToPng('/tmp/nope.svg', '/tmp/out.png', {
    fileExists: (target) => target !== '/tmp/nope.svg' && target !== '/tmp/out.png',
    run: () => {
      throw new Error('renderer must not be invoked for a missing SVG');
    },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /svg-not-found/);
  assert.equal(missing.attempts.length, 0);
  assert.ok(missing.installHint.length > 0, 'default install hint is provided');

  const noPng = tryRasterizeSvgToPng('/tmp/in.svg', '', rasterDeps().deps);
  assert.equal(noPng.ok, false);
  assert.equal(noPng.reason, 'png-path-missing');
});

test('tryRasterizeSvgToPng is safe against a throwing renderer implementation', () => {
  const result = tryRasterizeSvgToPng('/tmp/in.svg', '/tmp/out.png', {
    fileExists: (target) => target !== '/tmp/out.png',
    rsvgConvert: 'rsvg-convert',
    pythonCandidates: ['python3'],
    chromeCandidates: ['chrome'],
    run: () => {
      throw new Error('boom');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.renderer, null);
  assert.equal(result.attempts.length, 3);
  assert.ok(result.attempts.every((attempt) => attempt.error === 'boom'));
});
