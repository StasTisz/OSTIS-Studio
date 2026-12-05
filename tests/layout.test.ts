import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApplyLayoutCommand } from '../src/core/commands.ts';
import { createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { CommandHistory } from '../src/core/history.ts';
import { buildSceneGeometry, pointInPolygon } from '../src/rendering/geometry.ts';
import { computeScgLayout, layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readScs } from '../src/serialization/scs/read.ts';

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
