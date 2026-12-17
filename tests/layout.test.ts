import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ApplyLayoutCommand } from '../src/core/commands.ts';
import { addElement, buildPair, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { CommandHistory } from '../src/core/history.ts';
import {
  buildDisplayLabelResolver,
  findRedundantDictionaryNodeIds,
  isSyntheticSetIdtf,
  type Point,
  type ScgNode,
} from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { buildSceneGeometry, NODE_RADIUS, pointInPolygon } from '../src/rendering/geometry.ts';
import { placeAndResolveSatellites, segmentsStrictlyIntersect } from '../src/rendering/layout/bounds.ts';
import { nodeExtent } from '../src/rendering/layout/context.ts';
import { countTotalCrossings, minimizeCrossings } from '../src/rendering/layout/crossing.ts';
import { computeIncrementalLayout, computeScgLayout, layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readScs } from '../src/serialization/scs/read.ts';

function pointToSegmentDist(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

function boxesOverlap(a: ScgNode, b: ScgNode): boolean {
  const ea = nodeExtent(a);
  const eb = nodeExtent(b);
  return !(
    a.pos.x + ea.right <= b.pos.x - eb.left ||
    b.pos.x + eb.right <= a.pos.x - ea.left ||
    a.pos.y + ea.bottom <= b.pos.y - eb.top ||
    b.pos.y + eb.bottom <= a.pos.y - ea.top
  );
}

test('layoutScgDocument places nested contours, non-overlapping nodes, parallel bends, and self-loops with finite bounds', () => {
  const src = `
    sc_node_structure -> c_main;;
    c_main = [*
      sc_node_class -> a; b; c;;
      a => nrel_rel: b;;
      a -> b;;
      b _=> nrel_self:: b;;
      a => nrel_main_idtf: [Node A] (* <- lang_ru;; *);;
    *];;
    d -> e;;
  `;
  const { document } = readScs(src);
  layoutScgDocument(document);

  const geom = buildSceneGeometry(document);
  assert.ok(geom.bounds !== null);
  assert.ok(Number.isFinite(geom.bounds.minX) && Number.isFinite(geom.bounds.maxX));
  assert.ok(Number.isFinite(geom.bounds.minY) && Number.isFinite(geom.bounds.maxY));

  for (const el of document.elements.values()) {
    if (el.kind === 'node') {
      assert.ok(Number.isFinite(el.pos.x) && Number.isFinite(el.pos.y));
      if (el.parentId !== '0') {
        const contour = document.elements.get(el.parentId);
        assert.equal(contour?.kind, 'contour');
        if (contour?.kind === 'contour') {
          assert.equal(
            pointInPolygon(contour.points, el.pos),
            true,
            `node ${el.systemIdtf} must lie inside its contour`,
          );
        }
      }
    } else if (el.kind === 'pair') {
      if (el.beginId === el.endId) {
        assert.ok(el.points.length >= 2, 'self-loop must receive arc bend points');
      }
    }
  }

  // Parallel pairs between `a` and `b` must have distinct bend points.
  const nodeA = [...document.elements.values()].find((e) => e.kind === 'node' && e.systemIdtf === 'a');
  const nodeB = [...document.elements.values()].find((e) => e.kind === 'node' && e.systemIdtf === 'b');
  const abPairs = [...document.elements.values()].filter(
    (e) => e.kind === 'pair' && e.beginId === nodeA?.id && e.endId === nodeB?.id,
  );
  assert.equal(abPairs.length, 2);
  if (abPairs[0]?.kind === 'pair' && abPairs[1]?.kind === 'pair') {
    assert.equal(abPairs[0].points.length, 1);
    assert.equal(abPairs[1].points.length, 1);
    assert.notDeepEqual(abPairs[0].points[0], abPairs[1].points[0]);
  }
});

test('ApplyLayoutCommand executes, updates coordinates, undoes to exact original snapshot, and redoes cleanly', () => {
  const doc = createDocument();
  const c = createContour(doc, {
    systemIdtf: 'c1',
    points: [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 50 },
      { x: 0, y: 50 },
    ],
  });
  const n1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'A',
    pos: { x: 10, y: 10 },
    parentId: c.id,
  });
  const n2 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'B',
    pos: { x: 10, y: 10 },
    parentId: c.id,
  });
  const pair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: n1.id,
    endId: n2.id,
    parentId: c.id,
  });

  const history = new CommandHistory(doc);
  const snapshot = computeScgLayout(doc);
  history.execute(new ApplyLayoutCommand(snapshot));

  assert.notDeepEqual(n1.pos, n2.pos);
  assert.equal(pointInPolygon(c.points, n1.pos), true);
  assert.equal(pointInPolygon(c.points, n2.pos), true);
  assert.equal(pair.points.length, 0);

  history.undo();
  assert.deepEqual(n1.pos, { x: 10, y: 10 });
  assert.deepEqual(n2.pos, { x: 10, y: 10 });
  assert.deepEqual(c.points, [
    { x: 0, y: 0 },
    { x: 50, y: 0 },
    { x: 50, y: 50 },
    { x: 0, y: 50 },
  ]);

  history.redo();
  assert.notDeepEqual(n1.pos, n2.pos);
  assert.equal(pointInPolygon(c.points, n1.pos), true);
});

test('long-edge dummy routing avoids intermediate nodes b and c', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
  const d = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'd' });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: b.id, endId: c.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: c.id, endId: d.id });
  const longEdge = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: d.id });

  layoutScgDocument(doc);
  assert.ok(longEdge.points.length >= 1, 'long edge a -> d must receive dummy-routed bend points');

  const polyline = [a.pos, ...longEdge.points, d.pos];
  for (const midNode of [b, c]) {
    let minDist = Infinity;
    for (let i = 0; i < polyline.length - 1; i++) {
      minDist = Math.min(minDist, pointToSegmentDist(midNode.pos, polyline[i]!, polyline[i + 1]!));
    }
    assert.ok(minDist > NODE_RADIUS, `long edge must stay clear of ${midNode.systemIdtf} (dist=${minDist})`);
  }
});

test('crossing minimization untangles bipartite layer crossings to zero', () => {
  const layers = [
    ['a1', 'a2', 'a3', 'a4'],
    ['b1', 'b2', 'b3', 'b4'],
  ];
  const layerOf = new Map<string, number>([
    ['a1', 0],
    ['a2', 0],
    ['a3', 0],
    ['a4', 0],
    ['b1', 1],
    ['b2', 1],
    ['b3', 1],
    ['b4', 1],
  ]);
  const stepEdges = [
    { from: 'a1', to: 'b2' },
    { from: 'a2', to: 'b1' },
    { from: 'a3', to: 'b4' },
    { from: 'a4', to: 'b3' },
  ];
  const nextAdj = new Map<string, string[]>([
    ['a1', ['b2']],
    ['a2', ['b1']],
    ['a3', ['b4']],
    ['a4', ['b3']],
  ]);
  assert.ok(countTotalCrossings(layers, nextAdj) > 0);

  const ordered = minimizeCrossings(layers, stepEdges, layerOf, 16);
  assert.equal(countTotalCrossings(ordered, nextAdj), 0);
});

test('large leaf fan-out (> 6 leaves) folds into compact multi-column grid without overlaps', () => {
  const doc = createDocument();
  const root = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_root' });
  const leaves: ScgNode[] = [];
  for (let i = 1; i <= 14; i++) {
    const leaf = createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: `leaf_${String(i).padStart(2, '0')}`,
    });
    leaves.push(leaf);
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: root.id, endId: leaf.id });
  }

  layoutScgDocument(doc);
  const geom = buildSceneGeometry(doc);
  assert.ok(geom.bounds !== null);
  const distinctX = new Set(leaves.map((l) => Math.round(l.pos.x)));
  assert.ok(distinctX.size >= 2, `expected multi-column leaf grid, got ${distinctX.size} X columns`);
  assert.ok(geom.bounds.maxY - geom.bounds.minY < 14 * 60, 'multi-column height must be much smaller than 14 rows');

  for (let i = 0; i < leaves.length; i++) {
    for (let j = i + 1; j < leaves.length; j++) {
      assert.equal(boxesOverlap(leaves[i]!, leaves[j]!), false, `leaves ${i} and ${j} must not overlap`);
    }
  }
});

test('back-edge in a 4-cycle routes along component perimeter away from intermediate nodes', () => {
  const doc = createDocument();
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1' });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2' });
  const n3 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n3' });
  const n4 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n4' });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n2.id, endId: n3.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n3.id, endId: n4.id });
  const back = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n4.id, endId: n1.id });

  layoutScgDocument(doc);
  assert.ok(back.points.length >= 2, 'back-edge must receive >= 2 perimeter bend points');

  const midMinY = Math.min(n2.pos.y, n3.pos.y);
  const midMaxY = Math.max(n2.pos.y, n3.pos.y);
  const allAbove = back.points.every((p) => p.y < midMinY - NODE_RADIUS);
  const allBelow = back.points.every((p) => p.y > midMaxY + NODE_RADIUS);
  assert.ok(allAbove || allBelow, 'back-edge bends must route cleanly above or below intermediate nodes');
});

test('2D satellite placement avoids overlaps with long Cyrillic labels and sibling satellites', () => {
  const src = `
    concept_very_long_cyrillic_subject_a => nrel_main_idtf: [Очень длинный русскоязычный системный термин альфа] (* <- lang_ru;; *);;
    concept_very_long_cyrillic_subject_b => nrel_main_idtf: [Очень длинный русскоязычный системный термин бета] (* <- lang_ru;; *);;
    concept_very_long_cyrillic_subject_a => nrel_inclusion: concept_very_long_cyrillic_subject_b;;
    concept_very_long_cyrillic_subject_a _=> nrel_semantic_equivalence:: concept_very_long_cyrillic_subject_b;;
    concept_very_long_cyrillic_subject_a -> rrel_key_sc_element: concept_very_long_cyrillic_subject_b;;
  `;
  const { document } = readScs(src);
  layoutScgDocument(document);

  const nodes = [...document.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      assert.equal(
        boxesOverlap(nodes[i]!, nodes[j]!),
        false,
        `nodes ${nodes[i]!.systemIdtf} and ${nodes[j]!.systemIdtf} must not overlap`,
      );
    }
  }
  for (const el of document.elements.values()) {
    if (el.kind === 'pair') {
      assert.ok(Number.isFinite(el.beginDot) && Number.isFinite(el.endDot));
    }
  }
});

test('computeScgLayout is bit-exact deterministic across repeated runs on infosec_kb.scs', () => {
  const src = fs.readFileSync(new URL('../src/app/samples/infosec_kb.scs', import.meta.url), 'utf8');
  const { document: doc } = readScs(src);
  const run1 = computeScgLayout(doc);
  const run2 = computeScgLayout(doc);
  assert.deepEqual(run1, run2);
});

test('isSyntheticSetIdtf and hideSyntheticSets hide ..set_N canvas labels without mutating systemIdtf', () => {
  assert.equal(isSyntheticSetIdtf('..set_12'), true);
  assert.equal(isSyntheticSetIdtf('.._set_4'), true);
  assert.equal(isSyntheticSetIdtf('concept_asset'), false);

  const doc = createDocument();
  const synSet = createNode(doc, { scType: ScType.ConstNodeTuple.value, systemIdtf: '..set_1' });
  const named = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_airplane' });

  const resolver = buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true });
  assert.equal(resolver(synSet), '');
  assert.equal(resolver(named), 'concept_airplane');
  assert.equal(synSet.systemIdtf, '..set_1');
});

test('findRedundantDictionaryNodeIds finds isolated root dictionary nodes in infosec_kb.scs and 0 in kr_variant_100.scs', () => {
  const kbDoc = readScs(
    fs.readFileSync(new URL('../src/app/samples/infosec_kb.scs', import.meta.url), 'utf8'),
  ).document;
  const redundant = findRedundantDictionaryNodeIds(kbDoc);
  assert.ok(redundant.size > 0, 'expected isolated dictionary root declarations in infosec_kb.scs');

  const krDoc = readScs(
    fs.readFileSync(new URL('../src/app/samples/kr_variant_100.scs', import.meta.url), 'utf8'),
  ).document;
  assert.equal(findRedundantDictionaryNodeIds(krDoc).size, 0);
});

test('edge-aware satellite placement avoids crossing a neighboring primary edge when lower side is free', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', pos: { x: 200, y: 0 } });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c', pos: { x: 200, y: -42 } });
  const hostPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });
  const blockerPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: c.id });
  const sat = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_test', pos: { x: 0, y: 0 } });
  const satPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: sat.id, endId: hostPair.id });

  const nodePositions = new Map<string, Point>([
    [a.id, a.pos],
    [b.id, b.pos],
    [c.id, c.pos],
  ]);
  const pairShapes = new Map([
    [hostPair.id, { points: [], beginDot: 0, endDot: 0 }],
    [blockerPair.id, { points: [], beginDot: 0, endDot: 0 }],
    [satPair.id, { points: [], beginDot: 0, endDot: 0.5 }],
  ]);
  const primaryPolylines = new Map<string, readonly Point[]>([
    [hostPair.id, [a.pos, b.pos]],
    [blockerPair.id, [a.pos, c.pos]],
  ]);

  placeAndResolveSatellites(
    [
      {
        node: sat,
        attrPairId: satPair.id,
        hostPairId: hostPair.id,
        polyline: [a.pos, b.pos],
        segIndex: 0,
        siblingIndex: 0,
      },
    ],
    [a.id, b.id, c.id],
    [a.id, b.id, c.id],
    primaryPolylines,
    doc,
    nodePositions,
    pairShapes,
    new Map(),
    nodeExtent,
  );

  const satPos = nodePositions.get(sat.id)!;
  assert.ok(satPos.y > 0, `expected satellite to prefer clear bottom side below y=0, got y=${satPos.y}`);
  const attachPt = { x: 200 * pairShapes.get(satPair.id)!.endDot, y: 0 };
  assert.equal(segmentsStrictlyIntersect(satPos, attachPt, a.pos, c.pos), false);
});

test('computeIncrementalLayout is pure, respects computeScgLayout({ pinnedIds }), and preserves pair-on-pair topological order', () => {
  const doc = createDocument();
  const pinnedA = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'pinned_a', pos: { x: 100, y: 100 } });
  const newX = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'new_x', pos: { x: 0, y: 0 } });
  const newY = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'new_y', pos: { x: 0, y: 0 } });
  const attr = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_1', pos: { x: 0, y: 0 } });

  // Deliberately insert attribute pair BEFORE its host pair so a single-pass clone would drop it!
  const hostPairId = 'host_pair_later';
  const attrPair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: attr.id,
    endId: hostPairId,
  });
  const hostPair = addElement(
    doc,
    buildPair(
      doc,
      {
        scType: ScType.ConstCommonArc.value,
        beginId: newX.id,
        endId: newY.id,
      },
      hostPairId,
    ),
  );

  const pinnedIds = new Set([pinnedA.id]);
  const snap1 = computeIncrementalLayout(doc, pinnedIds);
  const snap2 = computeScgLayout(doc, { pinnedIds });

  // Purity: original document must NOT be mutated.
  assert.deepEqual(pinnedA.pos, { x: 100, y: 100 });
  assert.deepEqual(newX.pos, { x: 0, y: 0 });
  assert.deepEqual(newY.pos, { x: 0, y: 0 });
  assert.deepEqual(attr.pos, { x: 0, y: 0 });

  // Both APIs produce identical deterministic snapshots.
  assert.deepEqual(snap1, snap2);
  assert.deepEqual(snap1.nodePositions.get(pinnedA.id), { x: 100, y: 100 });

  const xPos = snap1.nodePositions.get(newX.id)!;
  const yPos = snap1.nodePositions.get(newY.id)!;
  const attrPos = snap1.nodePositions.get(attr.id)!;
  assert.notDeepEqual(xPos, yPos);
  assert.notDeepEqual(attrPos, xPos);
  // Attribute pair must have been cloned and laid out with a valid attachment dot along `hostPair`.
  const attrShape = snap1.pairShapes.get(attrPair.id)!;
  assert.ok(attrShape.endDot > 0 && attrShape.endDot < 1, `expected attr endDot in (0,1), got ${attrShape.endDot}`);
  assert.ok(snap1.pairShapes.has(hostPair.id));
});

test('computeIncrementalLayout anchors new neighbors near pinned nodes, places lang_* tags on pinned links, and expands pinned contours', () => {
  const doc = createDocument();
  const pinnedA = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'anchor_a', pos: { x: 100, y: 100 } });
  const pinnedFar = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'far_z', pos: { x: 1400, y: 100 } });
  const pinnedLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: 100, y: 360 },
    content: { kind: 'string', data: 'Pinned link text', mimeType: 'text/plain', fileName: '', visible: true },
  });
  const outerContour = createContour(doc, {
    systemIdtf: 'c_outer',
    points: [
      { x: 500, y: 300 },
      { x: 760, y: 300 },
      { x: 760, y: 480 },
      { x: 500, y: 480 },
    ],
  });
  const innerContour = createContour(doc, {
    systemIdtf: 'c_inner',
    parentId: outerContour.id,
    points: [
      { x: 530, y: 340 },
      { x: 720, y: 340 },
      { x: 720, y: 450 },
      { x: 530, y: 450 },
    ],
  });
  const untouchedContour = createContour(doc, {
    systemIdtf: 'c_untouched',
    points: [
      { x: 900, y: 300 },
      { x: 1050, y: 300 },
      { x: 1050, y: 400 },
      { x: 900, y: 400 },
    ],
  });
  const pinnedInside = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'in_pinned',
    parentId: innerContour.id,
    pos: { x: 590, y: 395 },
  });

  const pinnedIds = new Set([
    pinnedA.id,
    pinnedFar.id,
    pinnedLink.id,
    outerContour.id,
    innerContour.id,
    untouchedContour.id,
    pinnedInside.id,
  ]);

  // 1. New neighbor attached to `pinnedA` + cross-boundary attribute on `pinnedA -> neighbor`.
  const newNeighbor = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'neighbor_b' });
  const crossPair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: pinnedA.id,
    endId: newNeighbor.id,
  });
  const crossAttr = createNode(doc, { scType: ScType.ConstNodeNonRole.value, systemIdtf: 'nrel_rel' });
  const crossAttrPair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: crossAttr.id,
    endId: crossPair.id,
  });

  // 2. Unpinned `lang_ru` tag on pinned visible `sc-link`.
  const langTag = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: langTag.id, endId: pinnedLink.id });

  // 3. New children added inside `innerContour`.
  const newChild1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'child_new_1',
    parentId: innerContour.id,
  });
  const newChild2 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'child_new_2',
    parentId: innerContour.id,
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: newChild1.id,
    endId: newChild2.id,
    parentId: innerContour.id,
  });

  const snap = computeIncrementalLayout(doc, pinnedIds);

  // Pinned nodes and untouched contour stay bit-exact.
  assert.deepEqual(snap.nodePositions.get(pinnedA.id), { x: 100, y: 100 });
  assert.deepEqual(snap.nodePositions.get(pinnedInside.id), { x: 590, y: 395 });
  assert.deepEqual(snap.contourPoints.get(untouchedContour.id), untouchedContour.points);

  // Anchoring: `newNeighbor` sits close to `pinnedA` (far closer than `pinnedFar` at x=1400).
  const neighPos = snap.nodePositions.get(newNeighbor.id)!;
  const distToA = Math.hypot(neighPos.x - pinnedA.pos.x, neighPos.y - pinnedA.pos.y);
  const distToFar = Math.hypot(neighPos.x - pinnedFar.pos.x, neighPos.y - pinnedFar.pos.y);
  assert.ok(
    distToA < 400 && distToA < distToFar,
    `expected neighbor anchored near A, distA=${distToA}, distFar=${distToFar}`,
  );
  assert.equal(snap.pairShapes.get(crossAttrPair.id)?.endDot, 0.5);

  // Language tag sits cleanly beside `pinnedLink` without overlapping it.
  const tagPos = snap.nodePositions.get(langTag.id)!;
  const tagDist = Math.hypot(tagPos.x - pinnedLink.pos.x, tagPos.y - pinnedLink.pos.y);
  assert.ok(tagDist > 20 && tagDist < 350, `expected lang_ru near pinnedLink, got dist=${tagDist}`);

  // Nested pinned contours auto-expand to enclose all old and new children.
  const expandedInner = snap.contourPoints.get(innerContour.id)!;
  const expandedOuter = snap.contourPoints.get(outerContour.id)!;
  const c1Pos = snap.nodePositions.get(newChild1.id)!;
  const c2Pos = snap.nodePositions.get(newChild2.id)!;
  assert.equal(pointInPolygon(expandedInner, pinnedInside.pos), true, 'pinned child must remain inside innerContour');
  assert.equal(pointInPolygon(expandedInner, c1Pos), true, 'new child 1 must lie inside expanded innerContour');
  assert.equal(pointInPolygon(expandedInner, c2Pos), true, 'new child 2 must lie inside expanded innerContour');
  for (const pt of expandedInner) {
    assert.equal(pointInPolygon(expandedOuter, pt), true, 'expanded outerContour must enclose expanded innerContour');
  }
});

test('computeIncrementalLayout handles concave contours, contour obstacles, bottom-up nesting, 3-level chains, multiple lang tags, and pair-only additions', () => {
  // 1. Concave L-shaped pinned contour must expand to enclose a child landing in its bbox cutout.
  {
    const doc = createDocument();
    const concave = createContour(doc, {
      points: [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 200, y: 200 },
        { x: 400, y: 200 },
        { x: 400, y: 400 },
        { x: 0, y: 400 },
      ],
    });
    const pinnedChild = createNode(doc, {
      scType: ScType.ConstNode.value,
      parentId: concave.id,
      pos: { x: 160, y: 100 },
    });
    const newChild = createNode(doc, { scType: ScType.ConstNode.value, parentId: concave.id });

    const snap = computeIncrementalLayout(doc, new Set([concave.id, pinnedChild.id]));
    const expanded = snap.contourPoints.get(concave.id)!;
    assert.equal(pointInPolygon(expanded, pinnedChild.pos), true);
    assert.equal(pointInPolygon(expanded, snap.nodePositions.get(newChild.id)!), true);
  }

  // 2. Root-level neighbor anchored to `pinnedA` avoids landing inside an unrelated adjacent pinned contour.
  {
    const doc = createDocument();
    const pinnedA = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const unrelatedContour = createContour(doc, {
      points: [
        { x: 180, y: 40 },
        { x: 380, y: 40 },
        { x: 380, y: 200 },
        { x: 180, y: 200 },
      ],
    });
    const newB = createNode(doc, { scType: ScType.ConstNode.value });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: pinnedA.id, endId: newB.id });

    const snap = computeIncrementalLayout(doc, new Set([pinnedA.id, unrelatedContour.id]));
    const bPos = snap.nodePositions.get(newB.id)!;
    assert.equal(
      pointInPolygon(unrelatedContour.points, bPos),
      false,
      'root neighbor must not land inside unrelated pinned contour',
    );
  }

  // 3. Nested pinned contours receiving new children in BOTH inner and outer scopes process bottom-up without swallowing.
  {
    const doc = createDocument();
    const outer = createContour(doc, {
      points: [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
        { x: 400, y: 300 },
        { x: 0, y: 300 },
      ],
    });
    const inner = createContour(doc, {
      parentId: outer.id,
      points: [
        { x: 50, y: 50 },
        { x: 180, y: 50 },
        { x: 180, y: 180 },
        { x: 50, y: 180 },
      ],
    });
    const pinnedIn = createNode(doc, { scType: ScType.ConstNode.value, parentId: inner.id, pos: { x: 140, y: 115 } });
    // Insert outer child BEFORE inner children to verify explicit depth sorting rather than insertion order.
    const newOuter = createNode(doc, { scType: ScType.ConstNode.value, parentId: outer.id });
    const newIn1 = createNode(doc, { scType: ScType.ConstNode.value, parentId: inner.id });
    const newIn2 = createNode(doc, { scType: ScType.ConstNode.value, parentId: inner.id });

    const snap = computeIncrementalLayout(doc, new Set([outer.id, inner.id, pinnedIn.id]));
    const innerPts = snap.contourPoints.get(inner.id)!;
    const outerPts = snap.contourPoints.get(outer.id)!;
    const newOuterPos = snap.nodePositions.get(newOuter.id)!;
    assert.equal(pointInPolygon(innerPts, snap.nodePositions.get(newIn1.id)!), true);
    assert.equal(pointInPolygon(innerPts, snap.nodePositions.get(newIn2.id)!), true);
    assert.equal(pointInPolygon(innerPts, newOuterPos), false, 'expanded inner contour must not swallow outer sibling');
    assert.equal(pointInPolygon(outerPts, newOuterPos), true);
  }

  // 4. Deep 3-level cross-boundary pair-on-pair-on-pair chain inserted in reverse order.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const b = createNode(doc, { scType: ScType.ConstNode.value });
    const attr1 = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_1' });
    const attr2 = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_2' });
    const p3 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: attr2.id, endId: 'p2_id' });
    const p2 = addElement(
      doc,
      buildPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: attr1.id, endId: 'p1_id' }, 'p2_id'),
    );
    addElement(doc, buildPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id }, 'p1_id'));

    const snap = computeIncrementalLayout(doc, new Set([a.id]));
    assert.equal(snap.pairShapes.get(p2.id)?.endDot, 0.5);
    assert.equal(snap.pairShapes.get(p3.id)?.endDot, 0.5);
    assert.notDeepEqual(snap.nodePositions.get(attr1.id), snap.nodePositions.get(attr2.id));
  }

  // 5. Multiple `lang_*` tags on one pinned link near another pinned node do not overlap each other or the blocker.
  {
    const doc = createDocument();
    const link = createNode(doc, {
      scType: ScType.ConstNodeLink.value,
      pos: { x: 200, y: 200 },
      content: { kind: 'string', data: 'Термин', mimeType: 'text/plain', fileName: '', visible: true },
    });
    const blocker = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'blocker', pos: { x: 120, y: 230 } });
    const langRu = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
    const langEn = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_en' });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: langRu.id, endId: link.id });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: langEn.id, endId: link.id });

    const snap = computeIncrementalLayout(doc, new Set([link.id, blocker.id]));
    const ruNode = { ...langRu, pos: snap.nodePositions.get(langRu.id)! };
    const enNode = { ...langEn, pos: snap.nodePositions.get(langEn.id)! };
    assert.equal(boxesOverlap(ruNode, enNode), false, 'lang_ru and lang_en must not overlap each other');
    assert.equal(boxesOverlap(ruNode, blocker), false, 'lang_ru must not overlap pinned blocker');
    assert.equal(boxesOverlap(enNode, blocker), false, 'lang_en must not overlap pinned blocker');
  }

  // 6. Pair-only unpinned addition targeting a pinned pair still initializes `endDot` to 0.5.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 300, y: 100 } });
    const attr = createNode(doc, { scType: ScType.ConstNodeRole.value, pos: { x: 200, y: 40 } });
    const host = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });
    const attrPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: attr.id, endId: host.id });

    const snap = computeIncrementalLayout(doc, new Set([a.id, b.id, attr.id, host.id]));
    assert.equal(snap.pairShapes.get(attrPair.id)?.endDot, 0.5);
  }
});
