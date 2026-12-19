import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { NODE_NOT_DEFINE_RADIUS, NODE_RADIUS, NODE_VAR_HALF, buildSceneGeometry } from '../src/rendering/geometry.ts';
import {
  DEFAULT_HIT_TOLERANCE_PX,
  findSnapTarget,
  hitErasableVertex,
  hitHandle,
  hitTest,
  hitTestScreen,
} from '../src/rendering/hitTest.ts';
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

test('RG-M2: hitTest prefers nested/child contours over bowtie, smaller-parent, and <3-point degenerate contours', () => {
  const doc = createDocument();
  const bowtie = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 200 },
      { x: 200, y: 0 },
      { x: 0, y: 200 },
    ],
  });
  const inner = createContour(doc, {
    points: [
      { x: 10, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 120 },
      { x: 10, y: 120 },
    ],
  });

  // Child contour with larger area than parent must still win because it renders on top (higher depth).
  const parent = createContour(doc, {
    points: [
      { x: 300, y: 0 },
      { x: 360, y: 0 },
      { x: 360, y: 60 },
      { x: 300, y: 60 },
    ],
  });
  const bigChild = createContour(doc, {
    parentId: parent.id,
    points: [
      { x: 280, y: -20 },
      { x: 400, y: -20 },
      { x: 400, y: 100 },
      { x: 280, y: 100 },
    ],
  });
  // Degenerate 2-point contour must be ignored even directly on its edge.
  const degen = createContour(doc, {
    parentId: bigChild.id,
    points: [
      { x: 300, y: 0 },
      { x: 360, y: 0 },
      { x: 360, y: 60 },
    ],
  });
  degen.points = [
    { x: 300, y: 30 },
    { x: 360, y: 30 },
  ];

  const geom = buildSceneGeometry(doc);
  assert.equal(hitTest(doc, geom, { x: 25, y: 100 }, 4)?.elementId, inner.id);
  assert.equal(hitTest(doc, geom, { x: 330, y: 30 }, 4)?.elementId, bigChild.id);
  assert.notEqual(hitTest(doc, geom, { x: 330, y: 30 }, 4)?.elementId, degen.id);
  assert.notEqual(bowtie.id, inner.id);
});

test('RG-M6 & boundary crossing: extreme zooms, node shapes, negative tolerance, and invalid inputs', () => {
  const emptyDoc = createDocument();
  assert.equal(hitTest(emptyDoc, buildSceneGeometry(emptyDoc), { x: 0, y: 0 }, 8), null);

  const doc = createDocument();
  const cNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const vNode = createNode(doc, { scType: ScType.VarNode.value, pos: { x: 100, y: 0 } });
  const uNode = createNode(doc, { scType: ScType.Node.value, pos: { x: 200, y: 0 } });
  const link = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: 400, y: 0 },
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Boundary' },
  });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 200 },
      { x: 100, y: 200 },
      { x: 100, y: 300 },
      { x: 0, y: 300 },
    ],
  });
  // Overlapping node z-order: later-created node wins at coincident position.
  const bottomNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 600, y: 0 } });
  const topNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 600, y: 0 } });
  const geom = buildSceneGeometry(doc);
  const linkBox = geom.linkBoxes.get(link.id)!;

  const tol = 5;
  const eps = 0.01;
  // Exact r + tol - eps vs r + tol + eps across all 4 node shapes + contour edge.
  assert.equal(hitTest(doc, geom, { x: NODE_RADIUS + tol - eps, y: 0 }, tol)?.elementId, cNode.id);
  assert.equal(hitTest(doc, geom, { x: NODE_RADIUS + tol + eps, y: 0 }, tol), null);

  assert.equal(hitTest(doc, geom, { x: 100 + NODE_VAR_HALF + tol - eps, y: 0 }, tol)?.elementId, vNode.id);
  assert.equal(hitTest(doc, geom, { x: 100 + NODE_VAR_HALF + tol + eps, y: 0 }, tol), null);

  assert.equal(hitTest(doc, geom, { x: 200 + NODE_NOT_DEFINE_RADIUS + tol - eps, y: 0 }, tol)?.elementId, uNode.id);
  assert.equal(hitTest(doc, geom, { x: 200 + NODE_NOT_DEFINE_RADIUS + tol + eps, y: 0 }, tol), null);

  assert.equal(hitTest(doc, geom, { x: 400 + linkBox.width / 2 + tol - eps, y: 0 }, tol)?.elementId, link.id);
  assert.equal(hitTest(doc, geom, { x: 400 + linkBox.width / 2 + tol + eps, y: 0 }, tol), null);

  assert.equal(hitTest(doc, geom, { x: 100 + tol - eps, y: 250 }, tol)?.elementId, contour.id);
  assert.equal(hitTest(doc, geom, { x: 100 + tol + eps, y: 250 }, tol), null);

  assert.equal(hitTest(doc, geom, { x: 600, y: 0 }, 0)?.elementId, topNode.id);
  assert.notEqual(bottomNode.id, topNode.id);

  // hitTestScreen exact boundary crossing at minZoom=0.1 and maxZoom=8 for pen & touch.
  const singleDoc = createDocument();
  const soloNode = createNode(singleDoc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const soloGeom = buildSceneGeometry(singleDoc);
  for (const zoom of [0.1, 8]) {
    const vp = createViewport({ panX: 0, panY: 0, zoom });
    for (const kind of ['pen', 'touch'] as const) {
      const tolScene = DEFAULT_HIT_TOLERANCE_PX[kind] / zoom;
      const inScreen = { x: (NODE_RADIUS + tolScene - 0.05) * zoom, y: 0 };
      const outScreen = { x: (NODE_RADIUS + tolScene + 0.05) * zoom, y: 0 };
      assert.equal(hitTestScreen(singleDoc, soloGeom, vp, inScreen, kind)?.elementId, soloNode.id);
      assert.equal(hitTestScreen(singleDoc, soloGeom, vp, outScreen, kind), null);
    }
  }

  // RG-M6: zoom <= 0 / NaN must return null; negative tolerance clamps to 0 (center still hits); NaN point returns null.
  assert.equal(hitTestScreen(doc, geom, { panX: 0, panY: 0, zoom: 0 }, { x: 0, y: 0 }, 'pen'), null);
  assert.equal(hitTestScreen(doc, geom, { panX: 0, panY: 0, zoom: -1 }, { x: 0, y: 0 }, 'touch'), null);
  assert.equal(hitTestScreen(doc, geom, { panX: 0, panY: 0, zoom: Number.NaN }, { x: 0, y: 0 }, 'mouse'), null);
  assert.equal(hitTest(doc, geom, { x: 0, y: 0 }, -50)?.elementId, cNode.id);
  assert.equal(hitTest(doc, geom, { x: 0, y: 0 }, Number.NaN)?.elementId, cNode.id);
  assert.equal(hitTest(doc, geom, { x: Number.NaN, y: 0 }, 8), null);
  assert.equal(hitHandle(doc, geom, new Set([contour.id]), { x: Infinity, y: 0 }, 8), null);
});

test('RG-m5: hitHandle (bus/contour/vertex>midpoint) and hitErasableVertex reverse z-order & min-point guards', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
  // Node placed directly under a bend vertex to verify hitHandle resolves independently of hitTest.
  createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 50 } });

  // Two overlapping bend vertices at (100, 50): p2 is later in Map (higher z-order) -> must win!
  const p1 = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: b.id,
    points: [{ x: 100, y: 50 }],
  });
  const p2 = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: b.id,
    points: [{ x: 100, y: 50 }],
  });

  // Short bus (2 pts -> not erasable) & 3-point bus (pts[0] forbidden, pts[1..2] erasable).
  const shortBus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 120 },
    ],
  });
  const longBus = createBus(doc, {
    ownerId: b.id,
    points: [
      { x: 200, y: 0 },
      { x: 200, y: 80 },
      { x: 260, y: 80 },
    ],
  });

  // Triangle contour (3 pts -> not erasable) & quad contour (4 pts -> erasable).
  const tri = createContour(doc, {
    points: [
      { x: 300, y: 0 },
      { x: 350, y: 0 },
      { x: 325, y: 50 },
    ],
  });
  const quad = createContour(doc, {
    points: [
      { x: 400, y: 0 },
      { x: 480, y: 0 },
      { x: 480, y: 80 },
      { x: 400, y: 80 },
    ],
  });

  const geom = buildSceneGeometry(doc);

  // hitHandle: vertex beats midpoint when coincident; bus forbids pts[0]; contour allows pts[0].
  const onBend = hitHandle(doc, geom, new Set([p1.id]), { x: 100, y: 50 }, 6);
  assert.equal(onBend?.kind, 'vertex');
  assert.equal(onBend?.elementId, p1.id);

  assert.equal(hitHandle(doc, geom, new Set([longBus.id]), { x: 200, y: 0 }, 2), null);
  assert.equal(hitHandle(doc, geom, new Set([longBus.id]), { x: 200, y: 80 }, 4)?.pointIndex, 1);
  assert.equal(hitHandle(doc, geom, new Set([quad.id]), { x: 400, y: 0 }, 4)?.pointIndex, 0);

  // RG-m5: hitErasableVertex picks topmost element (p2 over p1) in reverse z-order.
  const erasedPair = hitErasableVertex(doc, { x: 100, y: 50 }, 4);
  assert.equal(erasedPair?.elementId, p2.id);
  assert.equal(erasedPair?.pointIndex, 0);

  // Min-point guards: 2-pt bus and 3-pt contour cannot have vertices erased; 3-pt bus (idx>=1) and 4-pt contour can.
  assert.equal(hitErasableVertex(doc, { x: 0, y: 120 }, 4), null);
  assert.equal(hitErasableVertex(doc, { x: 200, y: 0 }, 2), null);
  assert.equal(hitErasableVertex(doc, { x: 260, y: 80 }, 4)?.elementId, longBus.id);
  assert.equal(hitErasableVertex(doc, { x: 300, y: 0 }, 4), null);
  assert.equal(hitErasableVertex(doc, { x: 480, y: 80 }, 4)?.elementId, quad.id);
  assert.equal(hitErasableVertex(doc, { x: Number.NaN, y: 0 }, 4), null);
  assert.ok(shortBus.id !== tri.id);

  // RG-M1: hitHandle midpoint must not overflow (a.x + b.x) / 2 on 1e308 coordinates.
  const farDoc = createDocument();
  const fa = createNode(farDoc, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 0 } });
  const fb = createNode(farDoc, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 100 } });
  const fp = createPair(farDoc, { scType: ScType.ConstCommonArc.value, beginId: fa.id, endId: fb.id });
  const farHit = hitHandle(farDoc, buildSceneGeometry(farDoc), new Set([fp.id]), { x: 1e308, y: 50 }, 8);
  assert.equal(farHit?.kind, 'midpoint');
  assert.deepEqual(farHit?.point, { x: 1e308, y: 50 });
});
