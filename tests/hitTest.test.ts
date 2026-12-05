import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { buildSceneGeometry } from '../src/rendering/geometry.ts';
import { findSnapTarget, hitHandle, hitTest, hitTestScreen } from '../src/rendering/hitTest.ts';
import { createViewport } from '../src/rendering/viewport.ts';

const OUTER = [
  { x: 0, y: 0 },
  { x: 300, y: 0 },
  { x: 300, y: 300 },
  { x: 0, y: 300 },
];

const INNER = [
  { x: 50, y: 50 },
  { x: 150, y: 50 },
  { x: 150, y: 150 },
  { x: 50, y: 150 },
];

test('hitTest prioritizes node > pair > bus > contour and innermost nested contour', () => {
  const doc = createDocument();
  const outer = createContour(doc, { points: OUTER });
  const inner = createContour(doc, { points: INNER, parentId: outer.id });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 60, y: 60 }, parentId: inner.id });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 60 }, parentId: outer.id });
  const bus = createBus(doc, {
    ownerId: n1.id,
    points: [
      { x: 60, y: 60 },
      { x: 60, y: 140 },
    ],
    parentId: inner.id,
  });
  const pair = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: n1.id, endId: n2.id });

  const geom = buildSceneGeometry(doc);

  // Node beats overlapping pair, bus, and contours.
  assert.equal(hitTest(doc, geom, { x: 63, y: 60 }, 8)?.elementId, n1.id);
  // Pair beats contours.
  assert.equal(hitTest(doc, geom, { x: 130, y: 60 }, 8)?.elementId, pair.id);
  // Bus beats contours.
  assert.equal(hitTest(doc, geom, { x: 60, y: 110 }, 8)?.elementId, bus.id);
  // Inside both inner and outer contour -> inner wins.
  assert.equal(hitTest(doc, geom, { x: 110, y: 110 }, 8)?.elementId, inner.id);
  // Outside inner, inside outer -> outer wins.
  assert.equal(hitTest(doc, geom, { x: 250, y: 250 }, 8)?.elementId, outer.id);
  // Outside everything -> null.
  assert.equal(hitTest(doc, geom, { x: 500, y: 500 }, 8), null);
});

test('hitTestScreen scales tolerance by pointerKind and viewport zoom', () => {
  const doc = createDocument();
  const n = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
  const geom = buildSceneGeometry(doc);
  const vp = createViewport({ panX: 0, panY: 0, zoom: 1 });

  // Distance from edge of radius 10 is 14px -> pen (8px) misses, touch (20px) hits.
  assert.equal(hitTestScreen(doc, geom, vp, { x: 124, y: 100 }, 'pen'), null);
  assert.equal(hitTestScreen(doc, geom, vp, { x: 124, y: 100 }, 'touch')?.elementId, n.id);

  // Zoomed out 0.5x: 10px screen mouse tolerance = 20px in scene, so 124 hits.
  const zoomedOut = createViewport({ zoom: 0.5 });
  assert.equal(hitTestScreen(doc, geom, zoomedOut, { x: 62, y: 50 }, 'mouse')?.elementId, n.id);
});

test('findSnapTarget respects excludeIds and returns valid dot on line elements', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 0 } });
  const p = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });
  const geom = buildSceneGeometry(doc);

  const hit = findSnapTarget(doc, geom, { x: 50, y: 2 }, 8);
  assert.equal(hit?.elementId, p.id);
  assert.ok(hit !== null && Math.abs(hit.dot - 0.5) < 0.05);

  const excluded = findSnapTarget(doc, geom, { x: 50, y: 2 }, 8, new Set([p.id]));
  assert.equal(excluded, null);
});

test('hitHandle finds bend vertices and segment midpoints on selected pairs', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
  const p = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: b.id,
    points: [{ x: 100, y: 60 }],
  });
  const geom = buildSceneGeometry(doc);
  const selected = new Set([p.id]);

  const vHit = hitHandle(doc, geom, selected, { x: 102, y: 58 }, 8);
  assert.equal(vHit?.kind, 'vertex');
  assert.equal(vHit?.pointIndex, 0);

  // Midpoint of first segment (between beginPoint ~(10, 5) and (100, 60)).
  const poly = geom.pairPolylines.get(p.id)!;
  const midX = (poly[0]!.x + poly[1]!.x) / 2;
  const midY = (poly[0]!.y + poly[1]!.y) / 2;
  const mHit = hitHandle(doc, geom, selected, { x: midX, y: midY }, 8);
  assert.equal(mHit?.kind, 'midpoint');
  assert.equal(mHit?.pointIndex, 0);
});
