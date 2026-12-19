import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ApplyLayoutCommand } from '../src/core/commands.ts';
import {
  NO_PARENT,
  addElement,
  buildNode,
  buildPair,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  validateDocument,
} from '../src/core/document.ts';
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
  assert.equal(
    boxesOverlap({ ...langTag, pos: tagPos }, pinnedLink),
    false,
    'lang_ru satellite must not overlap pinnedLink bounding box',
  );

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

test('full layout routes ScgBus trunks with distinct dots and L6 incremental layout anchors unpinned bus to pinned owner', () => {
  // 1. Full layout routes a hub bus with 3 branches cleanly from its owner node
  {
    const doc = createDocument();
    const hub = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'hub' });
    const bus = createBus(doc, {
      ownerId: hub.id,
      points: [
        { x: 0, y: 0 },
        { x: 0, y: 40 },
      ],
    });
    const t1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 't1' });
    const t2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 't2' });
    const t3 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 't3' });
    const p1 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: t1.id });
    const p2 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: t2.id });
    const p3 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: t3.id });

    layoutScgDocument(doc);
    assert.ok(bus.points.length >= 2);
    assert.ok(Math.hypot(bus.points[0]!.x - hub.pos.x, bus.points[0]!.y - hub.pos.y) < 1e-6);
    const busLen = bus.points.slice(1).reduce((s, pt, idx) => {
      const prev = bus.points[idx]!;
      return s + Math.hypot(pt.x - prev.x, pt.y - prev.y);
    }, 0);
    assert.ok(busLen >= 40, `expected routed bus length >= 40, got ${busLen}`);
    const dots = [p1.beginDot, p2.beginDot, p3.beginDot];
    for (const d of dots) {
      assert.ok(d > 0 && d < bus.points.length - 1, `bus dot out of range: ${d}`);
    }
    assert.equal(new Set(dots.map((d) => d.toFixed(4))).size, 3);
  }

  // 2. L6: Unpinned ScgBus on a pinned owner (both bus-only incremental and inside a pinned contour)
  {
    const doc = createDocument();
    const contour = createContour(doc, {
      points: [
        { x: 60, y: 60 },
        { x: 180, y: 60 },
        { x: 180, y: 140 },
        { x: 60, y: 140 },
      ],
    });
    const pinnedOwner = createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'pinned_hub',
      parentId: contour.id,
      pos: { x: 120, y: 100 },
    });
    const pinnedTarget = createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'pinned_target',
      pos: { x: 320, y: 140 },
    });
    const unpinnedBus = createBus(doc, {
      ownerId: pinnedOwner.id,
      parentId: contour.id,
      points: [
        { x: 0, y: 0 },
        { x: 0, y: 80 },
      ],
    });
    const unpinnedPair = createPair(doc, {
      scType: ScType.ConstPermPosArc.value,
      beginId: unpinnedBus.id,
      endId: pinnedTarget.id,
    });

    const snap = computeIncrementalLayout(doc, new Set([contour.id, pinnedOwner.id, pinnedTarget.id]));
    const pts = snap.busPoints.get(unpinnedBus.id)!;
    assert.deepEqual(pts[0], { x: 120, y: 100 }, 'L6: unpinned bus start must anchor to pinned owner position');
    assert.deepEqual(pts[1], { x: 120, y: 180 }, 'L6: unpinned bus trunk must translate relative to pinned owner');
    const dot = snap.pairShapes.get(unpinnedPair.id)!.beginDot;
    assert.ok(dot > 0 && dot < 1, `expected initialized bus dot in (0, 1), got ${dot}`);

    // Pinned contour expands to enclose the newly positioned bus
    const expandedContour = snap.contourPoints.get(contour.id)!;
    for (const pt of pts) {
      assert.equal(pointInPolygon(expandedContour, pt), true, 'pinned contour must expand to enclose unpinned bus');
    }
  }

  // 3. L6 edge cases: satellite on bus-originating pair sees moved bus position, zero-length bus recovers,
  //    multi-segment polyline bus spreads dots across segments, and concave L-contour encloses bus.
  {
    const doc = createDocument();
    const owner = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'owner', pos: { x: 400, y: 300 } });
    const target = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'target', pos: { x: 600, y: 300 } });
    const bus = createBus(doc, {
      ownerId: owner.id,
      points: [
        { x: 0, y: 0 },
        { x: 0, y: 40 },
        { x: 0, y: 80 },
      ],
    });
    const pair1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: bus.id, endId: target.id });
    const pair2 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: target.id });
    const attr = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_1' });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: attr.id, endId: pair1.id });

    const snap = computeIncrementalLayout(doc, new Set([owner.id, target.id]));
    const attrPos = snap.nodePositions.get(attr.id)!;
    const distFromTrueMid = Math.hypot(attrPos.x - 500, attrPos.y - 320);
    assert.ok(
      distFromTrueMid < 120,
      `L6: edge-attribute satellite on unpinned bus pair must anchor near moved midpoint, got dist=${distFromTrueMid.toFixed(1)}`,
    );
    const d1 = snap.pairShapes.get(pair1.id)!.beginDot;
    const d2 = snap.pairShapes.get(pair2.id)!.beginDot;
    assert.ok(d1 > 0 && d1 < 2 && d2 > 0 && d2 < 2 && d2 > 1, `expected polyline dots across 2 segments: ${d1}, ${d2}`);
  }
  {
    const doc = createDocument();
    const owner = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const degenerateBus = createBus(doc, {
      ownerId: owner.id,
      points: [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ],
    });
    const snap = computeIncrementalLayout(doc, new Set([owner.id]));
    const pts = snap.busPoints.get(degenerateBus.id)!;
    assert.deepEqual(pts[0], { x: 100, y: 100 });
    assert.ok(Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y) >= 40, 'zero-length bus must get default span');
  }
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
    const owner = createNode(doc, { scType: ScType.ConstNode.value, parentId: concave.id, pos: { x: 180, y: 180 } });
    const bus = createBus(doc, {
      ownerId: owner.id,
      parentId: concave.id,
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
    });
    const snap = computeIncrementalLayout(doc, new Set([concave.id, owner.id]));
    const expanded = snap.contourPoints.get(concave.id)!;
    for (const pt of snap.busPoints.get(bus.id)!) {
      assert.equal(pointInPolygon(expanded, pt), true, 'concave pinned contour must expand to cover unpinned bus');
    }
  }
});

test('layout handles degenerate graphs: empty doc, single node, cyclic contours, allPinned, and unknown pinnedIds', () => {
  // Empty document
  const emptyDoc = createDocument();
  const emptySnap = computeScgLayout(emptyDoc);
  assert.equal(emptySnap.nodePositions.size, 0);
  assert.equal(emptySnap.pairShapes.size, 0);
  assert.equal(emptySnap.busPoints.size, 0);
  assert.equal(emptySnap.contourPoints.size, 0);
  assert.doesNotThrow(() => layoutScgDocument(emptyDoc));

  // Single-node document
  const singleDoc = createDocument();
  const solo = createNode(singleDoc, { scType: ScType.ConstNode.value, systemIdtf: 'solo' });
  layoutScgDocument(singleDoc);
  assert.ok(Number.isFinite(solo.pos.x) && Number.isFinite(solo.pos.y));

  // Cyclic parentId contours (`c1 <-> c2`) must terminate with finite coordinates
  const cyclicDoc = createDocument();
  const c1 = createContour(cyclicDoc, {
    systemIdtf: 'c1',
    points: [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 50 },
    ],
  });
  const c2 = createContour(cyclicDoc, {
    systemIdtf: 'c2',
    parentId: c1.id,
    points: [
      { x: 10, y: 10 },
      { x: 40, y: 10 },
      { x: 40, y: 40 },
    ],
  });
  c1.parentId = c2.id;
  const nInC1 = createNode(cyclicDoc, { scType: ScType.ConstNode.value, parentId: c1.id });
  const nInC2 = createNode(cyclicDoc, { scType: ScType.ConstNode.value, parentId: c2.id });
  layoutScgDocument(cyclicDoc);
  for (const el of cyclicDoc.elements.values()) {
    if (el.kind === 'node') {
      assert.ok(Number.isFinite(el.pos.x) && Number.isFinite(el.pos.y));
    } else if (el.kind === 'contour') {
      assert.ok(el.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }
  }
  assert.ok(pointInPolygon(c1.points, nInC1.pos) || pointInPolygon(c2.points, nInC2.pos));

  // Incremental layout with allPinned + non-existent pinned IDs leaves every element bit-exact
  const pinDoc = createDocument();
  const pA = createNode(pinDoc, { scType: ScType.ConstNode.value, pos: { x: 42, y: 84 } });
  const pB = createNode(pinDoc, { scType: ScType.ConstNode.value, pos: { x: 199, y: 211 } });
  const pEdge = createPair(pinDoc, { scType: ScType.ConstPermPosArc.value, beginId: pA.id, endId: pB.id });
  const allSnap = computeIncrementalLayout(pinDoc, new Set([pA.id, pB.id, pEdge.id, 'ghost_pinned_999']));
  assert.deepEqual(allSnap.nodePositions.get(pA.id), { x: 42, y: 84 });
  assert.deepEqual(allSnap.nodePositions.get(pB.id), { x: 199, y: 211 });
  assert.deepEqual(allSnap.pairShapes.get(pEdge.id), { points: [], beginDot: 0, endDot: 0 });
});

test('minimizeCrossings untangles >= 3 layers and handles empty / single-element layers safely', () => {
  // 4-layer graph with crossings across every layer boundary
  const layers = [
    ['l0_a', 'l0_b', 'l0_c'],
    ['l1_c', 'l1_a', 'l1_b'],
    ['l2_b', 'l2_c', 'l2_a'],
    ['l3_a', 'l3_c', 'l3_b'],
  ];
  const layerOf = new Map<string, number>();
  for (let i = 0; i < layers.length; i++) {
    for (const id of layers[i]!) layerOf.set(id, i);
  }
  const stepEdges = [
    { from: 'l0_a', to: 'l1_a' },
    { from: 'l0_b', to: 'l1_b' },
    { from: 'l0_c', to: 'l1_c' },
    { from: 'l1_a', to: 'l2_a' },
    { from: 'l1_b', to: 'l2_b' },
    { from: 'l1_c', to: 'l2_c' },
    { from: 'l2_a', to: 'l3_a' },
    { from: 'l2_b', to: 'l3_b' },
    { from: 'l2_c', to: 'l3_c' },
  ];
  const nextAdj = new Map<string, string[]>();
  for (const e of stepEdges) {
    nextAdj.set(e.from, [...(nextAdj.get(e.from) ?? []), e.to]);
  }
  const beforeCrossings = countTotalCrossings(layers, nextAdj);
  assert.ok(beforeCrossings >= 4, `expected >= 4 initial crossings across 4 layers, got ${beforeCrossings}`);

  const ordered = minimizeCrossings(layers, stepEdges, layerOf, 24);
  assert.equal(countTotalCrossings(ordered, nextAdj), 0);

  // Degenerate layers: empty and single-element layers must not throw
  assert.deepEqual(minimizeCrossings([], [], new Map(), 8), []);
  assert.deepEqual(minimizeCrossings([['only'], []], [], new Map([['only', 0]]), 8), [['only'], []]);
});

test('LA-C1: 12_000-node chain and deep nested contours lay out iteratively without stack overflow', () => {
  const chainDoc = createDocument();
  let prev = createNode(chainDoc, { scType: ScType.ConstNode.value });
  for (let i = 1; i < 12_000; i++) {
    const next = createNode(chainDoc, { scType: ScType.ConstNode.value });
    createPair(chainDoc, { scType: ScType.ConstPermPosArc.value, beginId: prev.id, endId: next.id });
    prev = next;
  }
  const snap = computeScgLayout(chainDoc);
  assert.equal(snap.nodePositions.size, 12_000);
  for (const pos of snap.nodePositions.values()) {
    assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
  }

  // Deeply nested contour hierarchy (600 levels) must not overflow visitScope / translateSubtree.
  const nestedDoc = createDocument();
  let parentId = NO_PARENT;
  for (let i = 0; i < 600; i++) {
    const c = createContour(nestedDoc, {
      parentId,
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 50, y: 50 },
      ],
    });
    parentId = c.id;
  }
  const leaf = createNode(nestedDoc, { scType: ScType.ConstNode.value, parentId });
  const nestedSnap = computeScgLayout(nestedDoc);
  const leafPos = nestedSnap.nodePositions.get(leaf.id)!;
  assert.ok(Number.isFinite(leafPos.x) && Number.isFinite(leafPos.y));
  assert.equal(nestedSnap.contourPoints.size, 600);
});

test('LA-C2: NaN in unpinned element coordinates, LayoutOptions, and unrouted buses are sanitized cleanly', () => {
  const doc = createDocument();
  const pinned = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
  const dirtyNode = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  dirtyNode.pos.x = Number.NaN;
  dirtyNode.pos.y = Number.POSITIVE_INFINITY;
  const dirtyPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: pinned.id, endId: dirtyNode.id });
  dirtyPair.points.push({ x: Number.NaN, y: 5 });
  const dirtyBus = createBus(doc, {
    ownerId: dirtyNode.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 50 },
    ],
  });
  dirtyBus.points[1]!.y = Number.NaN;

  const badOptions = {
    layerGapX: Number.NaN,
    rowGapY: Number.POSITIVE_INFINITY,
    componentGap: -10,
    contourPadding: Number.NaN,
  };

  const fullSnap = computeScgLayout(doc, badOptions);
  for (const pos of fullSnap.nodePositions.values()) {
    assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
  }
  for (const pts of fullSnap.busPoints.values()) {
    assert.ok(pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  }

  const incSnap = computeIncrementalLayout(doc, new Set([pinned.id]), badOptions);
  assert.deepEqual(incSnap.nodePositions.get(pinned.id), { x: 100, y: 100 });
  const nextDirtyPos = incSnap.nodePositions.get(dirtyNode.id)!;
  assert.ok(Number.isFinite(nextDirtyPos.x) && Number.isFinite(nextDirtyPos.y));
  const nextDirtyBus = incSnap.busPoints.get(dirtyBus.id)!;
  assert.ok(nextDirtyBus.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  const nextDirtyPair = incSnap.pairShapes.get(dirtyPair.id)!;
  assert.ok(nextDirtyPair.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
});

test('LA-C3: unpinned outer contour wrapping pinned descendants fits around them instead of detaching', () => {
  const doc = createDocument();
  const outer = createContour(doc, {
    systemIdtf: 'outer',
    points: [
      { x: 0, y: 0 },
      { x: 160, y: 0 },
      { x: 160, y: 100 },
      { x: 0, y: 100 },
    ],
  });
  const mid = createContour(doc, {
    systemIdtf: 'mid',
    parentId: outer.id,
    points: [
      { x: 0, y: 0 },
      { x: 160, y: 0 },
      { x: 160, y: 100 },
      { x: 0, y: 100 },
    ],
  });
  const pinnedChild = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'pinned_child',
    parentId: mid.id,
    pos: { x: 600, y: 450 },
  });
  const freeSibling = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'free_sibling',
    parentId: mid.id,
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: pinnedChild.id,
    endId: freeSibling.id,
    parentId: mid.id,
  });

  const snap = computeIncrementalLayout(doc, new Set([pinnedChild.id]));
  assert.deepEqual(snap.nodePositions.get(pinnedChild.id), { x: 600, y: 450 });
  const midPts = snap.contourPoints.get(mid.id)!;
  const outerPts = snap.contourPoints.get(outer.id)!;
  const freePos = snap.nodePositions.get(freeSibling.id)!;
  assert.equal(pointInPolygon(midPts, { x: 600, y: 450 }), true, 'mid contour must enclose pinned child');
  assert.equal(pointInPolygon(midPts, freePos), true, 'mid contour must enclose free sibling');
  assert.equal(pointInPolygon(outerPts, { x: 600, y: 450 }), true, 'outer contour must enclose pinned child');
  assert.equal(pointInPolygon(outerPts, freePos), true, 'outer contour must enclose free sibling');
});

test('LA-C4 & LA-C5: NO_PARENT bus/pair inside contour stay attached in full & incremental layout, and pinned bus auto-pins owner', () => {
  // 1. Full layout: NO_PARENT bus owned by node inside c1 + NO_PARENT self-loop/parallel pair inside c1
  {
    const doc = createDocument();
    const other = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'other_root' });
    const other2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'other_root_2' });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: other.id, endId: other2.id });

    const c1 = createContour(doc, {
      systemIdtf: 'c1',
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
    });
    const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', parentId: c1.id });
    const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', parentId: c1.id });
    // Valid bus with parentId === NO_PARENT whose owner n1 is inside c1 (LA-C4)
    const bus = createBus(doc, {
      ownerId: n1.id,
      parentId: NO_PARENT,
      points: [
        { x: 0, y: 0 },
        { x: 0, y: 60 },
      ],
    });
    // Valid pairs with parentId === NO_PARENT whose endpoints are both inside c1 (LA-C5)
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: n2.id, parentId: NO_PARENT });
    const loop = createPair(doc, {
      scType: ScType.ConstCommonArc.value,
      beginId: n1.id,
      endId: n1.id,
      parentId: NO_PARENT,
    });

    const snap = computeScgLayout(doc);
    const n1Pos = snap.nodePositions.get(n1.id)!;
    const busPts = snap.busPoints.get(bus.id)!;
    const c1Pts = snap.contourPoints.get(c1.id)!;
    assert.ok(
      Math.hypot(busPts[0]!.x - n1Pos.x, busPts[0]!.y - n1Pos.y) < 1e-6,
      'LA-C4: NO_PARENT bus must stay attached to its owner inside c1',
    );
    for (const pt of busPts) {
      assert.equal(pointInPolygon(c1Pts, pt), true, 'LA-C4: bus trunk must stay inside owner contour c1');
    }
    const loopPts = snap.pairShapes.get(loop.id)!.points;
    assert.ok(loopPts.length >= 2, 'self-loop inside c1 must have bend points');
    for (const pt of loopPts) {
      assert.equal(pointInPolygon(c1Pts, pt), true, 'LA-C5: NO_PARENT self-loop bends must stay inside c1');
    }
  }

  // 2. Incremental layout (Owner Decision #1): pinned bus with unpinned owner automatically pins owner
  {
    const doc = createDocument();
    const owner = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'owner', pos: { x: 320, y: 240 } });
    const bus = createBus(doc, {
      ownerId: owner.id,
      points: [
        { x: 320, y: 240 },
        { x: 320, y: 360 },
      ],
    });
    const leaf = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'leaf' });
    const pair = createPair(doc, {
      scType: ScType.ConstPermPosArc.value,
      beginId: bus.id,
      endId: leaf.id,
      beginDot: 0.5,
    });

    // Only bus is explicitly in pinnedIds; owner is NOT in raw pinnedIds
    const snap = computeIncrementalLayout(doc, new Set([bus.id, pair.id]));
    assert.deepEqual(
      snap.nodePositions.get(owner.id),
      { x: 320, y: 240 },
      'LA-C4: owner of pinned bus must stay pinned',
    );
    assert.deepEqual(snap.busPoints.get(bus.id), [
      { x: 320, y: 240 },
      { x: 320, y: 360 },
    ]);
  }

  // 3. Incremental layout: pinned bus whose unpinned owner is inside an unpinned contour, plus NO_PARENT bent pair inside pinned contour
  {
    const doc = createDocument();
    const outer = createContour(doc, {
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
    });
    const owner = createNode(doc, { scType: ScType.ConstNode.value, parentId: outer.id, pos: { x: 500, y: 500 } });
    const bus = createBus(doc, {
      ownerId: owner.id,
      parentId: NO_PARENT,
      points: [
        { x: 500, y: 500 },
        { x: 500, y: 580 },
      ],
    });
    const snap = computeIncrementalLayout(doc, new Set([bus.id]));
    assert.deepEqual(snap.nodePositions.get(owner.id), { x: 500, y: 500 });
    const outerPts = snap.contourPoints.get(outer.id)!;
    for (const pt of snap.busPoints.get(bus.id)!) {
      assert.equal(
        pointInPolygon(outerPts, pt),
        true,
        'LA-C3+LA-C4: unpinned outer contour must wrap pinned bus and auto-pinned owner',
      );
    }
  }
  {
    const doc = createDocument();
    const tightPts = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const c1 = createContour(doc, { points: tightPts });
    const n1 = createNode(doc, { scType: ScType.ConstNode.value, parentId: c1.id, pos: { x: 30, y: 20 } });
    const n2 = createNode(doc, { scType: ScType.ConstNode.value, parentId: c1.id, pos: { x: 70, y: 20 } });
    createPair(doc, {
      scType: ScType.ConstCommonArc.value,
      beginId: n1.id,
      endId: n2.id,
      parentId: NO_PARENT,
      points: [{ x: 50, y: -80 }],
    });
    const snap = computeIncrementalLayout(doc, new Set([c1.id, n1.id, n2.id]));
    assert.equal(
      pointInPolygon(snap.contourPoints.get(c1.id)!, { x: 50, y: -80 }),
      true,
      'LA-C5: pinned contour must expand to enclose NO_PARENT bent pair even when no other unpinned nodes exist',
    );
  }
});

test('LA-M1, LA-M2, LA-M5: unpinned pair dots on pinned bus, tight pinned contour stability, and synthetic ID collision safety', () => {
  // LA-M1: unpinned pair attached to a pinned bus receives distinct dot in (0, segCount)
  {
    const doc = createDocument();
    const owner = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const bus = createBus(doc, {
      ownerId: owner.id,
      points: [
        { x: 100, y: 100 },
        { x: 100, y: 220 },
      ],
    });
    const t1 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 260, y: 140 } });
    const t2 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 260, y: 200 } });
    const pinnedPair = createPair(doc, {
      scType: ScType.ConstPermPosArc.value,
      beginId: bus.id,
      endId: t1.id,
      beginDot: 0.5,
    });
    const newPair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: t2.id });

    const snap = computeIncrementalLayout(doc, new Set([owner.id, bus.id, t1.id, t2.id, pinnedPair.id]));
    const newDot = snap.pairShapes.get(newPair.id)!.beginDot;
    assert.ok(
      newDot > 0 && newDot < 1 && Math.abs(newDot - 0.5) > 0.05,
      `LA-M1: expected distinct dot on pinned bus, got ${newDot}`,
    );
  }

  // LA-M2: tight pinned contour + unpinned bendless pair + unrelated external unpinned node must NOT expand the pinned contour
  {
    const doc = createDocument();
    const tightPts = [
      { x: 0, y: 0 },
      { x: 120, y: 0 },
      { x: 120, y: 80 },
      { x: 0, y: 80 },
    ];
    const c = createContour(doc, { points: tightPts });
    const a = createNode(doc, { scType: ScType.ConstNode.value, parentId: c.id, pos: { x: 30, y: 40 } });
    const b = createNode(doc, { scType: ScType.ConstNode.value, parentId: c.id, pos: { x: 90, y: 40 } });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id, parentId: c.id });
    createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } }); // unrelated external unpinned node

    const snap = computeIncrementalLayout(doc, new Set([c.id, a.id, b.id]));
    assert.deepEqual(
      snap.contourPoints.get(c.id),
      tightPts,
      'LA-M2: bendless unpinned pair must not spuriously expand tight pinned contour',
    );
  }

  // LA-M5: real elements named __layout_dummy_* and __leaf_grid_* must not collide with synthetic layout vertices
  {
    const doc = createDocument();
    const hub = buildNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'hub' }, 'hub');
    const mid = buildNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'mid' }, '__layout_dummy_0_l1');
    const tail = buildNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'tail' }, '__leaf_grid_hub');
    addElement(doc, hub);
    addElement(doc, mid);
    addElement(doc, tail);
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: hub.id, endId: mid.id });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: mid.id, endId: tail.id });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: hub.id, endId: tail.id }); // long edge span 2
    for (let i = 0; i < 8; i++) {
      const leaf = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: `leaf_${i}` });
      createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: hub.id, endId: leaf.id });
    }

    const snap = computeScgLayout(doc);
    assert.equal(snap.nodePositions.size, 11);
    const pHub = snap.nodePositions.get(hub.id)!;
    const pMid = snap.nodePositions.get(mid.id)!;
    const pTail = snap.nodePositions.get(tail.id)!;
    assert.ok(
      pHub.x < pMid.x && pMid.x < pTail.x,
      'LA-M5: colliding real IDs must keep distinct ordered layer positions',
    );
  }
});

test('H3 layout invariant fuzzer: 120 random graphs x full/incremental preserve finite coords, determinism, purity, pinned immutability, and 0 bus/contour detachment', () => {
  const makeRng = (seed: number) => {
    let s = seed >>> 0;
    return (): number => {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      return s / 0x1_0000_0000;
    };
  };

  const pinRatios = [0, 0.3, 0.7, 1.0];
  for (let g = 0; g < 120; g++) {
    const rand = makeRng((g + 1) * 9973);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
    const doc = createDocument();

    // Up to 4 nested contours
    const contours: string[] = [];
    const contourCount = Math.floor(rand() * 5);
    for (let i = 0; i < contourCount; i++) {
      const parentId = contours.length > 0 && rand() < 0.6 ? pick(contours) : NO_PARENT;
      const c = createContour(doc, {
        systemIdtf: `c_${i}`,
        parentId,
        points: [
          { x: i * 10, y: i * 10 },
          { x: i * 10 + 180, y: i * 10 },
          { x: i * 10 + 180, y: i * 10 + 120 },
          { x: i * 10, y: i * 10 + 120 },
        ],
      });
      contours.push(c.id);
    }

    // 4..14 nodes (including Cyrillic mainIdtfs, sc-links, visualAliasOfId clones)
    const nodes: string[] = [];
    const nodeCount = 4 + Math.floor(rand() * 11);
    for (let i = 0; i < nodeCount; i++) {
      const parentId = contours.length > 0 && rand() < 0.6 ? pick(contours) : NO_PARENT;
      const isLink = rand() < 0.15;
      const aliasOf = !isLink && nodes.length > 0 && rand() < 0.15 ? pick(nodes) : undefined;
      const n = createNode(doc, {
        scType: isLink ? ScType.ConstNodeLink.value : ScType.ConstNode.value,
        systemIdtf: `n_${i}`,
        mainIdtfs: rand() < 0.3 ? { lang_ru: `Узел ${i}` } : {},
        parentId,
        pos: { x: Math.floor(rand() * 500), y: Math.floor(rand() * 400) },
        ...(isLink ? { content: { kind: 'string', data: `link ${i}` } } : {}),
        ...(aliasOf !== undefined ? { visualAliasOfId: aliasOf } : {}),
      });
      nodes.push(n.id);
    }

    // 0..3 buses (including NO_PARENT buses whose owners are inside contours!)
    const buses: string[] = [];
    const usedOwners = new Set<string>();
    const busCount = Math.floor(rand() * 4);
    for (let i = 0; i < busCount && usedOwners.size < nodes.length; i++) {
      const ownerId = pick(nodes);
      if (usedOwners.has(ownerId)) continue;
      usedOwners.add(ownerId);
      const owner = doc.elements.get(ownerId)!;
      const pos = owner.kind === 'node' ? owner.pos : { x: 0, y: 0 };
      const busParent = rand() < 0.5 ? NO_PARENT : owner.parentId;
      const zeroLen = rand() < 0.2;
      const b = createBus(doc, {
        ownerId,
        parentId: busParent,
        points: [
          { x: pos.x, y: pos.y },
          { x: pos.x, y: zeroLen ? pos.y : pos.y + 60 },
        ],
      });
      buses.push(b.id);
    }

    // Pairs: node/bus endpoints, self-loops, mutual cycles, pair-on-pair chains, NO_PARENT pairs inside contours
    const endpoints: string[] = [...nodes, ...buses];
    const pairs: string[] = [];
    const pairCount = 3 + Math.floor(rand() * 14);
    for (let i = 0; i < pairCount; i++) {
      const beginId = pick(endpoints);
      const endId = pairs.length > 0 && rand() < 0.2 ? pick(pairs) : pick(endpoints);
      const bEl = doc.elements.get(beginId)!;
      const eEl = doc.elements.get(endId)!;
      const pairParent = rand() < 0.4 ? NO_PARENT : bEl.parentId === eEl.parentId ? bEl.parentId : NO_PARENT;
      const p = createPair(doc, {
        scType: ScType.ConstPermPosArc.value,
        beginId,
        endId,
        parentId: pairParent,
      });
      pairs.push(p.id);
    }
    assert.deepEqual(validateDocument(doc), [], `generated graph ${g} must be valid`);

    // 1. Full layout checks: determinism, completeness, finiteness, 0 bus detachment
    const full1 = computeScgLayout(doc);
    const full2 = computeScgLayout(doc);
    assert.deepEqual(full1, full2, `graph ${g}: full layout must be deterministic`);
    assert.equal(full1.nodePositions.size, nodes.length);
    assert.equal(full1.pairShapes.size, pairs.length);
    assert.equal(full1.busPoints.size, buses.length);
    assert.equal(full1.contourPoints.size, contours.length);
    for (const pos of full1.nodePositions.values()) assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
    for (const sh of full1.pairShapes.values()) {
      assert.ok(Number.isFinite(sh.beginDot) && Number.isFinite(sh.endDot));
      assert.ok(sh.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }
    // Zero bus detachment and 100% contour containment (nodes, child contours, buses, LCA pair bends) in full layout!
    const ancOf = (id: string): string[] => {
      const chain: string[] = [];
      let cur = doc.elements.get(id)?.parentId ?? NO_PARENT;
      while (cur !== NO_PARENT) {
        chain.push(cur);
        cur = doc.elements.get(cur)?.parentId ?? NO_PARENT;
      }
      chain.push(NO_PARENT);
      return chain;
    };
    const lcaContourOfPair = (pairId: string): string => {
      const p = doc.elements.get(pairId);
      if (p?.kind !== 'pair') return NO_PARENT;
      const bEl = doc.elements.get(p.beginId);
      const eEl = doc.elements.get(p.endId);
      if (bEl === undefined || eEl === undefined || bEl.kind === 'pair' || eEl.kind === 'pair') return NO_PARENT;
      const bId = bEl.kind === 'bus' ? bEl.ownerId : bEl.id;
      const eId = eEl.kind === 'bus' ? eEl.ownerId : eEl.id;
      const bAnc = ancOf(bId);
      const eAnc = new Set(ancOf(eId));
      return bAnc.find((a) => eAnc.has(a)) ?? NO_PARENT;
    };
    const assertContainment = (snap: ReturnType<typeof computeScgLayout>, mode: string): void => {
      for (const nid of nodes) {
        const n = doc.elements.get(nid)!;
        if (n.parentId !== NO_PARENT) {
          assert.equal(
            pointInPolygon(snap.contourPoints.get(n.parentId)!, snap.nodePositions.get(nid)!),
            true,
            `graph ${g} (${mode}): node ${nid} escaped contour ${n.parentId}`,
          );
        }
      }
      for (const cid of contours) {
        const c = doc.elements.get(cid)!;
        if (c.parentId !== NO_PARENT) {
          const parentPts = snap.contourPoints.get(c.parentId)!;
          for (const pt of snap.contourPoints.get(cid)!) {
            assert.equal(
              pointInPolygon(parentPts, pt),
              true,
              `graph ${g} (${mode}): child contour ${cid} escaped parent ${c.parentId}`,
            );
          }
        }
      }
      for (const bid of buses) {
        const bus = doc.elements.get(bid)!;
        if (bus.kind !== 'bus') continue;
        const bPts = snap.busPoints.get(bid)!;
        assert.ok(bPts.length >= 2 && bPts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
        const ownerPos = snap.nodePositions.get(bus.ownerId)!;
        assert.ok(
          Math.hypot(bPts[0]!.x - ownerPos.x, bPts[0]!.y - ownerPos.y) < 1e-6,
          `graph ${g} (${mode}): detached bus ${bid} from owner ${bus.ownerId}`,
        );
        const ownerParent = doc.elements.get(bus.ownerId)?.parentId ?? NO_PARENT;
        if (ownerParent !== NO_PARENT) {
          const cPts = snap.contourPoints.get(ownerParent)!;
          for (const pt of bPts) {
            assert.equal(
              pointInPolygon(cPts, pt),
              true,
              `graph ${g} (${mode}): bus ${bid} escaped owner contour ${ownerParent}`,
            );
          }
        }
      }
      for (const pid of pairs) {
        const lca = lcaContourOfPair(pid);
        if (lca !== NO_PARENT) {
          const cPts = snap.contourPoints.get(lca)!;
          for (const pt of snap.pairShapes.get(pid)!.points) {
            assert.equal(
              pointInPolygon(cPts, pt),
              true,
              `graph ${g} (${mode}): pair ${pid} bend escaped LCA contour ${lca}`,
            );
          }
        }
      }
    };
    assertContainment(full1, 'full');

    // 2. Apply full layout as baseline, then run incremental layout with a random pinned subset
    layoutScgDocument(doc);
    const ratio = pinRatios[g % pinRatios.length]!;
    const pinnedIds = new Set<string>();
    for (const id of doc.elements.keys()) {
      if (rand() < ratio) pinnedIds.add(id);
    }
    const beforeDocJson = JSON.stringify([...doc.elements.values()]);
    const inc1 = computeIncrementalLayout(doc, pinnedIds);
    const inc2 = computeIncrementalLayout(doc, pinnedIds);
    assert.deepEqual(inc1, inc2, `graph ${g}: incremental layout must be deterministic`);
    assert.equal(
      JSON.stringify([...doc.elements.values()]),
      beforeDocJson,
      `graph ${g}: incremental layout must be pure`,
    );

    for (const pos of inc1.nodePositions.values()) assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
    for (const sh of inc1.pairShapes.values()) {
      assert.ok(Number.isFinite(sh.beginDot) && Number.isFinite(sh.endDot));
      assert.ok(sh.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }
    for (const pts of inc1.contourPoints.values()) {
      assert.ok(pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }

    // Pinned nodes, pairs, and buses must remain bit-exact immutable
    for (const id of pinnedIds) {
      const el = doc.elements.get(id)!;
      if (el.kind === 'node') assert.deepEqual(inc1.nodePositions.get(id), el.pos);
      else if (el.kind === 'bus') assert.deepEqual(inc1.busPoints.get(id), el.points);
      else if (el.kind === 'pair') {
        assert.deepEqual(inc1.pairShapes.get(id), { points: el.points, beginDot: el.beginDot, endDot: el.endDot });
      }
    }

    // Zero bus detachment and 100% contour containment in incremental layout too!
    assertContainment(inc1, 'incremental');
  }
});
