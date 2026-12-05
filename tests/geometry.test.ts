import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import {
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  buildSceneGeometry,
  closestDotOnPolyline,
  crossContour,
  crossNode,
  estimateLinkBox,
  pointOnPolyline,
  polylineLength,
  samplePolylineAtLength,
} from '../src/rendering/geometry.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';

const SQUARE = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

test('pointOnPolyline and closestDotOnPolyline follow KBE segmentIndex + t semantics', () => {
  const poly = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];

  assert.deepEqual(pointOnPolyline(poly, 0), { x: 0, y: 0 });
  assert.deepEqual(pointOnPolyline(poly, 0.5), { x: 50, y: 0 });
  assert.deepEqual(pointOnPolyline(poly, 1), { x: 100, y: 0 });
  assert.deepEqual(pointOnPolyline(poly, 1.25), { x: 100, y: 25 });
  assert.deepEqual(pointOnPolyline(poly, -2), { x: 0, y: 0 });
  assert.deepEqual(pointOnPolyline(poly, 99), { x: 100, y: 100 });

  const hit = closestDotOnPolyline(poly, { x: 104, y: 75 });
  assert.ok(Math.abs(hit.dot - 1.75) < 1e-6);
  assert.deepEqual(hit.point, { x: 100, y: 75 });
  assert.equal(hit.distance, 4);
});

test('crossNode intersects const circles, var squares, not_define dots, and visible sc-links', () => {
  const doc = createDocument();
  const cNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 } });
  const vNode = createNode(doc, { scType: ScType.VarNode.value, pos: { x: 10, y: 20 } });
  const uNode = createNode(doc, { scType: ScType.Node.value, pos: { x: 10, y: 20 } });
  const lNode = createNode(doc, {
    scType: ScType.ConstNode.value,
    pos: { x: 10, y: 20 },
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'Solar System' },
  });

  const cHit = crossNode(cNode, { x: 110, y: 20 });
  assert.deepEqual(cHit, { x: 10 + NODE_RADIUS, y: 20 });

  const vHit = crossNode(vNode, { x: 110, y: 70 });
  assert.equal(vHit.x, 10 + NODE_VAR_HALF);
  assert.ok(vHit.y > 20 && vHit.y < 20 + NODE_VAR_HALF);

  const uHit = crossNode(uNode, { x: 10, y: 120 });
  assert.deepEqual(uHit, { x: 10, y: 20 + NODE_NOT_DEFINE_RADIUS });

  const box = estimateLinkBox(lNode);
  const lHit = crossNode(lNode, { x: 10, y: -100 }, box);
  assert.deepEqual(lHit, { x: 10, y: 20 - box.height / 2 });

  // Degenerate coincident point does not produce NaN.
  const same = crossNode(cNode, { x: 10, y: 20 });
  assert.ok(Number.isFinite(same.x) && Number.isFinite(same.y));
});

test('crossContour intersects contour boundary from both outside and inside', () => {
  const fromOutside = crossContour(SQUARE, { x: 200, y: 50 });
  assert.deepEqual(fromOutside, { x: 100, y: 50 });

  // Ray goes from `from` through bounding center (50, 50), matching SCgContour::cross.
  const fromInsideLeft = crossContour(SQUARE, { x: 25, y: 50 });
  assert.deepEqual(fromInsideLeft, { x: 100, y: 50 });

  const fromInsideRight = crossContour(SQUARE, { x: 75, y: 50 });
  assert.deepEqual(fromInsideRight, { x: 0, y: 50 });
});

test('polylineLength and samplePolylineAtLength return valid points and angles', () => {
  const poly = [
    { x: 0, y: 0 },
    { x: 30, y: 0 },
    { x: 30, y: 40 },
  ];
  assert.equal(polylineLength(poly), 70);
  const s1 = samplePolylineAtLength(poly, 15);
  assert.ok(s1 !== null);
  assert.deepEqual(s1.point, { x: 15, y: 0 });
  assert.equal(s1.angle, 0);

  const s2 = samplePolylineAtLength(poly, 50);
  assert.ok(s2 !== null);
  assert.deepEqual(s2.point, { x: 30, y: 20 });
  assert.ok(Math.abs(s2.angle - Math.PI / 2) < 1e-6);
  assert.equal(samplePolylineAtLength(poly, 90), null);
});

test('buildSceneGeometry resolves buses, pairs-on-pairs, and cycles without NaN or hanging', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 0 } });
  const c = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
  const bus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 100 },
    ],
  });
  const onBus = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: bus.id,
    endId: b.id,
    beginDot: 0.5,
  });
  const meta = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: onBus.id,
    endId: c.id,
    beginDot: 0.5,
  });

  // Cyclic pairs must still produce finite fallback polylines.
  const cyc1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: 'pending', endId: b.id });
  const cyc2 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: cyc1.id, endId: c.id });
  cyc1.beginId = cyc2.id;

  const geom = buildSceneGeometry(doc);
  const busPts = geom.busPolylines.get(bus.id);
  assert.ok(busPts && busPts[0]!.y === NODE_RADIUS);

  const onBusPts = geom.pairPolylines.get(onBus.id);
  assert.ok(onBusPts);
  assert.ok(Math.abs(onBusPts[0]!.y - (NODE_RADIUS + 100) / 2) < 1e-6);

  const metaPts = geom.pairPolylines.get(meta.id);
  assert.ok(metaPts && metaPts.length === 2);
  for (const pts of geom.pairPolylines.values()) {
    for (const p of pts) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
  }
  assert.ok(geom.bounds !== null);
});

test('buildSceneGeometry resolves every real GWF sample cleanly', () => {
  for (const name of sampleNames()) {
    const { document } = readGwf(loadSample(name));
    const geom = buildSceneGeometry(document);

    const pairCount = [...document.elements.values()].filter((e) => e.kind === 'pair').length;
    const busCount = [...document.elements.values()].filter((e) => e.kind === 'bus').length;
    assert.equal(geom.pairPolylines.size, pairCount, name);
    assert.equal(geom.busPolylines.size, busCount, name);
    assert.ok(geom.bounds !== null, name);

    for (const pts of geom.pairPolylines.values()) {
      assert.ok(pts.length >= 2, name);
      for (const p of pts) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), name);
    }
  }
});
