import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ApplyLayoutCommand } from '../src/core/commands.ts';
import { createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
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
import { computeScgLayout, layoutScgDocument } from '../src/rendering/layout/index.ts';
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
