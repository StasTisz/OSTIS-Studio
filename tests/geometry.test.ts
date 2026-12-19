import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import {
  IMAGE_CARD_HEIGHT,
  IMAGE_CARD_WIDTH,
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  buildContentDataUrl,
  buildSceneGeometry,
  closestDotOnPolyline,
  contourDepth,
  crossContour,
  crossNode,
  distanceToPolyline,
  effectiveContourArea,
  elementAnchorPoint,
  estimateLinkBox,
  innermostContourAt,
  isImageMimeType,
  isRenderableImageNode,
  isVisibleLink,
  pointInPolygon,
  pointOnPolyline,
  polygonArea,
  polygonBbox,
  polygonBboxCenter,
  polylineLength,
  rayRectIntersection,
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

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

test('RG-C3 & RG-m2: linkBox preserves surrogate pairs, truncates with ellipsis, and covers media helpers', () => {
  const doc = createDocument();
  const emojiNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: `A${'🚀'.repeat(20)}` },
  });
  const longEmojiNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: '🚀'.repeat(70) },
  });
  for (const node of [emojiNode, longEmojiNode]) {
    const box = estimateLinkBox(node);
    assert.ok(box.lines.length >= 1 && box.lines.length <= 4);
    for (const line of box.lines) {
      assert.equal(hasLoneSurrogate(line), false, `lone surrogate in wrapped line: ${JSON.stringify(line)}`);
    }
  }

  // RG-m2: wrapped line fills all 4 lines and another raw line follows -> must still append ellipsis.
  const wrappedOverflow = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: {
      kind: 'string',
      mimeType: 'text/plain',
      fileName: '',
      visible: true,
      data: `${'A'.repeat(112)}\nHidden line 2`,
    },
  });
  const overflowBox = estimateLinkBox(wrappedOverflow);
  assert.equal(overflowBox.lines.length, 4);
  assert.ok(overflowBox.lines[3]!.endsWith('…'), `expected trailing ellipsis, got ${overflowBox.lines[3]}`);

  // Media helpers & visibility predicates.
  const hiddenLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: false, data: 'secret' },
  });
  const emptyNode = createNode(doc, { scType: ScType.ConstNode.value });
  const pngNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: ' IMAGE/PNG ', fileName: '', visible: true, data: 'iVBORw==' },
  });
  const emptyImgNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'image/jpeg', fileName: '', visible: true, data: '' },
  });
  const binNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: '', fileName: '', visible: true, data: 'AAAA' },
  });
  const audioUnnamed = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'audio/ogg', fileName: '', visible: true, data: 'BBBB' },
  });

  assert.equal(isVisibleLink(emojiNode), true);
  assert.equal(isVisibleLink(hiddenLink), false);
  assert.equal(isVisibleLink(emptyNode), false);

  assert.equal(isImageMimeType('image/png'), true);
  assert.equal(isImageMimeType('  IMAGE/webp '), true);
  assert.equal(isImageMimeType('audio/mpeg'), false);

  assert.equal(isRenderableImageNode(pngNode), true);
  assert.equal(isRenderableImageNode(emptyImgNode), false);
  assert.equal(isRenderableImageNode(binNode), false);

  assert.equal(buildContentDataUrl(pngNode), 'data:IMAGE/PNG;base64,iVBORw==');
  assert.equal(buildContentDataUrl(binNode), 'data:application/octet-stream;base64,AAAA');
  assert.equal(buildContentDataUrl(emptyImgNode), undefined);
  assert.equal(buildContentDataUrl(emojiNode), undefined);

  assert.deepEqual(estimateLinkBox(pngNode), {
    width: IMAGE_CARD_WIDTH,
    height: IMAGE_CARD_HEIGHT,
    lines: ['[image]'],
  });
  assert.deepEqual(estimateLinkBox(binNode).lines, ['[binary]']);
  assert.deepEqual(estimateLinkBox(audioUnnamed).lines, ['[audio]']);
});

test('RG-M1 & RG-m3: geometry primitives resist 1e9/1e155/1e308 overflow, NaN, and degenerate polylines', () => {
  // 1. rayRectIntersection & crossNode on extreme / non-finite points.
  const rectHit = rayRectIntersection({ x: -1e308, y: 0 }, { x: 1e308, y: 0 }, 10, 10);
  assert.ok(Number.isFinite(rectHit.x) && Number.isFinite(rectHit.y));
  assert.equal(rectHit.y, 0);
  assert.ok(rectHit.x >= -1e308);

  const doc = createDocument();
  const cNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 } });
  const vNode = createNode(doc, { scType: ScType.VarNode.value, pos: { x: 10, y: 20 } });
  for (const bad of [
    { x: Number.NaN, y: 20 },
    { x: Infinity, y: 20 },
    { x: -Infinity, y: -Infinity },
  ]) {
    const ch = crossNode(cNode, bad);
    const vh = crossNode(vNode, bad);
    assert.ok(Number.isFinite(ch.x) && Number.isFinite(ch.y));
    assert.ok(Number.isFinite(vh.x) && Number.isFinite(vh.y));
  }

  // 2. closestDotOnPolyline & distanceToPolyline on 1e155, empty, 1-point, and NaN.
  const hugePoly = [
    { x: 0, y: 0 },
    { x: 1e155, y: 0 },
    { x: 1e155, y: 1e155 },
  ];
  const hugeHit = closestDotOnPolyline(hugePoly, { x: 1e155, y: 5e154 });
  assert.ok(Math.abs(hugeHit.dot - 1.5) < 1e-9, `expected dot 1.5, got ${hugeHit.dot}`);
  assert.equal(hugeHit.distance, 0);
  assert.equal(distanceToPolyline(hugePoly, { x: 1e155, y: 5e154 }), 0);

  assert.equal(closestDotOnPolyline([], { x: 5, y: 5 }).distance, Infinity);
  assert.equal(closestDotOnPolyline([{ x: Number.NaN, y: 0 }], { x: 0, y: 0 }).distance, Infinity);
  assert.equal(closestDotOnPolyline(SQUARE, { x: Number.NaN, y: 0 }, true).distance, Infinity);
  assert.equal(distanceToPolyline(SQUARE, { x: 0, y: 50 }, true), 0);

  // 3. pointOnPolyline on -1e308..1e308 & RG-m3 (+/-Infinity, NaN, empty, 1-pt).
  const mid308 = pointOnPolyline(
    [
      { x: -1e308, y: 0 },
      { x: 1e308, y: 0 },
    ],
    0.5,
  );
  assert.deepEqual(mid308, { x: 0, y: 0 });
  assert.deepEqual(pointOnPolyline(SQUARE, Infinity), SQUARE[SQUARE.length - 1]);
  assert.deepEqual(pointOnPolyline(SQUARE, -Infinity), SQUARE[0]);
  assert.deepEqual(pointOnPolyline(SQUARE, Number.NaN), SQUARE[0]);
  assert.deepEqual(pointOnPolyline([], 0.5), { x: 0, y: 0 });
  assert.deepEqual(pointOnPolyline([{ x: 7, y: 9 }], 5), { x: 7, y: 9 });

  // 4. samplePolylineAtLength on -1e308..1e308 and degenerate inputs.
  const samp308 = samplePolylineAtLength(
    [
      { x: -1e308, y: 0 },
      { x: 1e308, y: 0 },
    ],
    100,
  );
  assert.ok(samp308 !== null);
  assert.ok(Number.isFinite(samp308.point.x) && samp308.point.y === 0 && samp308.angle === 0);
  assert.equal(samplePolylineAtLength(SQUARE, -1), null);
  assert.equal(samplePolylineAtLength(SQUARE, Number.NaN), null);
  assert.equal(samplePolylineAtLength([{ x: 0, y: 0 }], 0), null);

  // 5. crossContour precision at 1e18, 1e155 (incl. huge polygon & non-convex U-shape), collinear, mid-NaN, and empty/1-point.
  assert.deepEqual(crossContour(SQUARE, { x: 1e18, y: 50 }), { x: 100, y: 50 });
  assert.deepEqual(crossContour(SQUARE, { x: 1e155, y: 50 }), { x: 100, y: 50 });
  const hugeSquare = [
    { x: 0, y: 0 },
    { x: 1e155, y: 0 },
    { x: 1e155, y: 1e155 },
    { x: 0, y: 1e155 },
  ];
  assert.deepEqual(crossContour(hugeSquare, { x: -1e155, y: 5e154 }), { x: 0, y: 5e154 });
  const uShape155 = [
    { x: 0, y: 0 },
    { x: 1e155, y: 0 },
    { x: 1e155, y: 1e155 },
    { x: 8e154, y: 1e155 },
    { x: 8e154, y: 2e154 },
    { x: 2e154, y: 2e154 },
    { x: 2e154, y: 1e155 },
    { x: 0, y: 1e155 },
  ];
  assert.deepEqual(crossContour(uShape155, { x: 5e154, y: 2e155 }), { x: 5e154, y: 2e154 });
  const midNanSquare = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: Number.NaN, y: Number.NaN },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ];
  assert.deepEqual(crossContour(midNanSquare, { x: 200, y: 50 }), { x: 100, y: 50 });
  const collinear = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 50, y: 0 },
  ];
  assert.deepEqual(crossContour(collinear, { x: 200, y: 0 }), { x: 100, y: 0 });
  assert.deepEqual(crossContour([], { x: 10, y: 10 }), { x: 0, y: 0 });
  assert.deepEqual(crossContour([{ x: 3, y: 4 }], { x: 10, y: 10 }), { x: 3, y: 4 });

  // 6. polygonArea catastrophic cancellation at 1e9, overflow at 1e155 / ±1e308, and mid-NaN closure.
  const shiftedSquare = [
    { x: 1e9, y: 1e9 },
    { x: 1e9 + 10, y: 1e9 },
    { x: 1e9 + 10, y: 1e9 + 10 },
    { x: 1e9, y: 1e9 + 10 },
  ];
  assert.equal(polygonArea(shiftedSquare), 100);
  const farSquare = [
    { x: 1e155, y: 1e155 },
    { x: 1e155 + 10, y: 1e155 },
    { x: 1e155 + 10, y: 1e155 + 10 },
    { x: 1e155, y: 1e155 + 10 },
  ];
  assert.ok(Number.isFinite(polygonArea(farSquare)));
  const huge308Tri = [
    { x: -1e308, y: 0 },
    { x: 1e308, y: 0 },
    { x: 1e308, y: 1e308 },
  ];
  const area308 = polygonArea(huge308Tri);
  assert.ok(!Number.isNaN(area308) && area308 > 0);
  assert.equal(polygonArea(midNanSquare), 10_000);
  assert.equal(
    polygonArea([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ]),
    0,
  );

  // 7. pointInPolygon at 1e155 without multiplication overflow and mid-NaN closure.
  const hugeTri = [
    { x: 0, y: 0 },
    { x: 1e155, y: 5e154 },
    { x: 5e154, y: 1e155 },
  ];
  assert.equal(pointInPolygon(hugeTri, { x: 5e154, y: 5e154 }), true);
  assert.equal(pointInPolygon(hugeTri, { x: -1, y: 0 }), false);
  assert.equal(pointInPolygon(midNanSquare, { x: 50, y: 50 }), true);
  assert.equal(pointInPolygon(SQUARE, { x: Number.NaN, y: 50 }), false);
  assert.equal(
    pointInPolygon(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      { x: 5, y: 0 },
    ),
    false,
  );

  // 8. polygonBbox & polygonBboxCenter ignore NaN in first vertex.
  const nanPoly = [{ x: Number.NaN, y: Number.NaN }, ...SQUARE];
  assert.deepEqual(polygonBbox(nanPoly), { minX: 0, minY: 0, maxX: 100, maxY: 100 });
  assert.deepEqual(polygonBboxCenter(nanPoly), { x: 50, y: 50 });
  assert.deepEqual(polygonBbox([]), { minX: 0, minY: 0, maxX: 0, maxY: 0 });
});

test('RG-M2, RG-m4, RG-m7: innermostContourAt, elementAnchorPoint, bus anchor, and VarNode bounds', () => {
  const doc = createDocument();
  // Bowtie (area === 0) vs nested normal inner contour.
  const bowtie = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 200 },
      { x: 200, y: 0 },
      { x: 0, y: 200 },
    ],
  });
  const insideBowtie = createContour(doc, {
    points: [
      { x: 10, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 120 },
      { x: 10, y: 120 },
    ],
  });
  assert.equal(innermostContourAt(doc, { x: 25, y: 100 }), insideBowtie.id);
  assert.equal(innermostContourAt(doc, { x: 500, y: 500 }), NO_PARENT);
  assert.equal(innermostContourAt(doc, { x: Number.NaN, y: 100 }), NO_PARENT);

  // Child contour with larger area than parent still wins by nesting depth.
  const smallParent = createContour(doc, {
    points: [
      { x: 300, y: 0 },
      { x: 360, y: 0 },
      { x: 360, y: 60 },
      { x: 300, y: 60 },
    ],
  });
  const bigChild = createContour(doc, {
    parentId: smallParent.id,
    points: [
      { x: 280, y: -20 },
      { x: 400, y: -20 },
      { x: 400, y: 100 },
      { x: 280, y: 100 },
    ],
  });
  // Degenerate 2-point contour must be ignored.
  const degenContour = createContour(doc, {
    parentId: bigChild.id,
    points: [
      { x: 300, y: 0 },
      { x: 360, y: 0 },
      { x: 360, y: 60 },
    ],
  });
  degenContour.points = [
    { x: 300, y: 0 },
    { x: 360, y: 60 },
  ];
  assert.equal(innermostContourAt(doc, { x: 330, y: 30 }), bigChild.id);
  assert.equal(contourDepth(doc, smallParent), 0);
  assert.equal(contourDepth(doc, bigChild), 1);
  assert.equal(effectiveContourArea(bowtie.points), 40_000);
  assert.equal(effectiveContourArea(degenContour.points), Infinity);
  // Cycle-safe contourDepth terminates without hanging on cyclic parentId.
  const cycDoc = createDocument();
  const cA = createContour(cycDoc, { points: SQUARE });
  const cB = createContour(cycDoc, { points: SQUARE, parentId: cA.id });
  cA.parentId = cB.id;
  assert.equal(contourDepth(cycDoc, cA), 1);

  // RG-m4: bus with pts[0] === pts[1] === owner.pos attaches toward first distinct point pts[2].
  const busDoc = createDocument();
  const owner = createNode(busDoc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const bus = createBus(busDoc, {
    ownerId: owner.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 100 },
    ],
  });
  const dangling = createPair(busDoc, {
    scType: ScType.ConstCommonArc.value,
    beginId: 'missing_id',
    endId: owner.id,
  });
  const selfLoop = createPair(busDoc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: owner.id,
    endId: owner.id,
    points: [
      { x: 40, y: -20 },
      { x: 40, y: 20 },
    ],
  });
  const emptyContour = createContour(busDoc, {
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  });
  emptyContour.points = [];
  const busGeom = buildSceneGeometry(busDoc);
  const busPts = busGeom.busPolylines.get(bus.id)!;
  assert.deepEqual(busPts[0], { x: 0, y: NODE_RADIUS });
  assert.ok(busGeom.pairPolylines.get(dangling.id)!.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));

  // elementAnchorPoint for all 4 kinds + empty contour.
  assert.deepEqual(elementAnchorPoint(owner, busGeom), { x: 0, y: 0 });
  assert.deepEqual(elementAnchorPoint(bus, busGeom), { x: 0, y: NODE_RADIUS });
  assert.equal(elementAnchorPoint(emptyContour, busGeom), null);
  const loopAnchor = elementAnchorPoint(selfLoop, busGeom);
  assert.ok(loopAnchor !== null && Number.isFinite(loopAnchor.x) && Number.isFinite(loopAnchor.y));
  assert.deepEqual(elementAnchorPoint(smallParent, buildSceneGeometry(doc)), { x: 330, y: 30 });

  // RG-m7: VarNode uses NODE_VAR_HALF (9), not NODE_RADIUS (10).
  const varDoc = createDocument();
  createNode(varDoc, { scType: ScType.VarNode.value, pos: { x: 50, y: 60 } });
  const varBounds = buildSceneGeometry(varDoc).bounds;
  assert.deepEqual(varBounds, {
    minX: 50 - NODE_VAR_HALF,
    minY: 60 - NODE_VAR_HALF,
    maxX: 50 + NODE_VAR_HALF,
    maxY: 60 + NODE_VAR_HALF,
  });
});

test('deterministic degenerate geometry fuzzer keeps polylines, bounds, and anchors finite across 150 scenes', () => {
  let seed = 0x51a7f00d;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const dots = [0, 0.5, 1, -1, -100, 5, 999, Number.NaN, Infinity, -Infinity];
  const coord = (): number => {
    const r = rand();
    if (r < 0.08) return 0;
    if (r < 0.16) return (rand() - 0.5) * 2e12;
    return (rand() - 0.5) * 1000;
  };

  for (let trial = 0; trial < 150; trial++) {
    const doc = createDocument();
    const ids: string[] = [];
    const nodeCount = 2 + (trial % 4);
    for (let i = 0; i < nodeCount; i++) {
      const n = createNode(doc, {
        scType: i % 3 === 0 ? ScType.VarNode.value : i % 3 === 1 ? ScType.Node.value : ScType.ConstNode.value,
        pos: { x: coord(), y: coord() },
      });
      ids.push(n.id);
    }
    // Degenerate / bowtie / <3-point contour.
    const cPtsCount = trial % 5;
    const cPts = Array.from({ length: cPtsCount }, () => ({ x: coord(), y: coord() }));
    const contour = createContour(doc, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ],
    });
    contour.points = cPts;
    ids.push(contour.id);

    // Zero-length or multi-segment bus.
    const ownerId = ids[0]!;
    const bPts =
      trial % 2 === 0
        ? [
            { x: 0, y: 0 },
            { x: 0, y: 0 },
          ]
        : [
            { x: coord(), y: coord() },
            { x: coord(), y: coord() },
            { x: coord(), y: coord() },
          ];
    const bus = createBus(doc, { ownerId, points: bPts });
    ids.push(bus.id);

    // Pairs including self-loops, dangling IDs, and extreme beginDot/endDot.
    for (let p = 0; p < 3; p++) {
      const beginId = p === 2 && trial % 3 === 0 ? 'nonexistent' : ids[Math.floor(rand() * ids.length)]!;
      const endId = ids[Math.floor(rand() * ids.length)]!;
      const pair = createPair(doc, {
        scType: ScType.ConstPermPosArc.value,
        beginId,
        endId,
        points: rand() < 0.5 ? [{ x: coord(), y: coord() }] : [],
      });
      pair.beginDot = dots[Math.floor(rand() * dots.length)]!;
      pair.endDot = dots[Math.floor(rand() * dots.length)]!;
      ids.push(pair.id);
    }

    const geom = buildSceneGeometry(doc);
    assert.ok(geom.bounds !== null);
    assert.ok(
      Number.isFinite(geom.bounds.minX) &&
        Number.isFinite(geom.bounds.minY) &&
        Number.isFinite(geom.bounds.maxX) &&
        Number.isFinite(geom.bounds.maxY),
    );
    for (const pts of geom.pairPolylines.values()) {
      assert.ok(pts.length >= 2);
      for (const pt of pts) assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y));
    }
    for (const pts of geom.busPolylines.values()) {
      for (const pt of pts) assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y));
    }
    for (const el of doc.elements.values()) {
      const anchor = elementAnchorPoint(el, geom);
      if (anchor !== null) {
        assert.ok(Number.isFinite(anchor.x) && Number.isFinite(anchor.y));
      }
    }
  }
});
