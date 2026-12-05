import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NO_PARENT,
  byKind,
  createContour,
  createDocument,
  createNode,
  createPair,
  validateDocument,
} from '../src/core/document.ts';
import { EditorController } from '../src/input/controller.ts';
import type { PointerSample } from '../src/input/types.ts';
import { ScType } from '../src/core/types.ts';

function ptr(overrides: Partial<PointerSample> & Pick<PointerSample, 'x' | 'y'>): PointerSample {
  return {
    pointerId: 1,
    pointerType: 'pen',
    button: 0,
    buttons: 1,
    timeStamp: 100,
    ...overrides,
  };
}

test('node tool creates nodes inside enclosing contour and supports undo/redo', () => {
  const doc = createDocument();
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
      { x: 0, y: 200 },
    ],
  });
  const ctrl = new EditorController(doc, { tool: 'node', activeNodeType: ScType.ConstNodeSuperclass.value });

  ctrl.onPointerDown(ptr({ x: 80, y: 90 }));
  ctrl.onPointerUp(ptr({ x: 80, y: 90, buttons: 0 }));

  const nodes = byKind(doc, 'node');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]?.scType, ScType.ConstNodeSuperclass.value);
  assert.equal(nodes[0]?.parentId, contour.id);
  assert.deepEqual(validateDocument(doc), []);

  assert.equal(ctrl.undo(), true);
  assert.equal(byKind(doc, 'node').length, 0);
  assert.equal(ctrl.redo(), true);
  assert.equal(byKind(doc, 'node').length, 1);
});

test('pair tool connects nodes, keeps straight arcs clean, preserves bends, and auto-creates missing nodes', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 50, y: 100 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 250, y: 100 } });
  const ctrl = new EditorController(doc, { tool: 'pair' });

  // 1. Straight pen stroke from a to b using coalesced events.
  ctrl.onPointerDown(ptr({ x: 52, y: 100 }));
  ctrl.onPointerMove(
    ptr({
      x: 200,
      y: 101,
      coalesced: [
        { x: 100, y: 101 },
        { x: 150, y: 99 },
        { x: 200, y: 101 },
      ],
    }),
  );
  ctrl.onPointerUp(ptr({ x: 248, y: 100, buttons: 0 }));

  let pairs = byKind(doc, 'pair');
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0]?.beginId, a.id);
  assert.equal(pairs[0]?.endId, b.id);
  assert.deepEqual(pairs[0]?.points, []);

  // 2. Curved stroke creates intermediate bend points.
  ctrl.onPointerDown(ptr({ x: 50, y: 100 }));
  ctrl.onPointerMove(
    ptr({
      x: 150,
      y: 180,
      coalesced: [
        { x: 100, y: 150 },
        { x: 150, y: 180 },
      ],
    }),
  );
  ctrl.onPointerUp(ptr({ x: 250, y: 100, buttons: 0 }));
  pairs = byKind(doc, 'pair');
  assert.equal(pairs.length, 2);
  assert.ok((pairs[1]?.points.length ?? 0) >= 1);

  // 3. Auto-create missing target node when ending on empty canvas, in ONE undo step.
  const beforeUndoCount = ctrl.getHistory().undoCount;
  ctrl.onPointerDown(ptr({ x: 50, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 50, y: 220 }));
  ctrl.onPointerUp(ptr({ x: 50, y: 260, buttons: 0 }));
  assert.equal(byKind(doc, 'node').length, 3);
  assert.equal(byKind(doc, 'pair').length, 3);
  assert.equal(ctrl.getHistory().undoCount, beforeUndoCount + 1);

  ctrl.undo();
  assert.equal(byKind(doc, 'node').length, 2);
  assert.equal(byKind(doc, 'pair').length, 2);
  assert.deepEqual(validateDocument(doc), []);
});

test('pair tool snaps onto existing pairs and buses with KBE dot position', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 100 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 100 } });
  const r = createNode(doc, { scType: ScType.ConstNodeNonRole.value, pos: { x: 100, y: 20 } });
  const basePair = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });

  const ctrl = new EditorController(doc, { tool: 'pair' });
  ctrl.onPointerDown(ptr({ x: 100, y: 20 }));
  ctrl.onPointerMove(ptr({ x: 100, y: 100 }));
  ctrl.onPointerUp(ptr({ x: 100, y: 100, buttons: 0 }));

  const pairs = byKind(doc, 'pair');
  assert.equal(pairs.length, 2);
  const meta = pairs[1]!;
  assert.equal(meta.beginId, r.id);
  assert.equal(meta.endId, basePair.id);
  assert.ok(Math.abs(meta.endDot - 0.5) < 0.05);
});

test('bus tool creates a bus on a node and refuses a duplicate bus on the same node', () => {
  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
  const ctrl = new EditorController(doc, { tool: 'bus' });

  ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 100, y: 180 }));
  ctrl.onPointerUp(ptr({ x: 100, y: 220, buttons: 0 }));
  assert.equal(byKind(doc, 'bus').length, 1);

  // Second attempt on same node is ignored.
  ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 180, y: 100 }));
  ctrl.onPointerUp(ptr({ x: 220, y: 100, buttons: 0 }));
  assert.equal(byKind(doc, 'bus').length, 1);
  assert.deepEqual(validateDocument(doc), []);
});

test('select tool drags node with its bus in one coalesced undo step, and drags empty canvas to pan', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
  const ctrl = new EditorController(doc, { tool: 'bus' });
  ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 100, y: 160 }));
  ctrl.onPointerUp(ptr({ x: 100, y: 180, buttons: 0 }));

  const bus = byKind(doc, 'bus')[0]!;
  const origBusY = bus.points[1]!.y;

  ctrl.setTool('select');
  const undoBeforeDrag = ctrl.getHistory().undoCount;
  ctrl.onPointerDown(ptr({ x: 100, y: 100, pointerType: 'mouse' }));
  ctrl.onPointerMove(ptr({ x: 120, y: 110, pointerType: 'mouse' }));
  ctrl.onPointerMove(ptr({ x: 150, y: 130, pointerType: 'mouse' }));
  ctrl.onPointerUp(ptr({ x: 150, y: 130, pointerType: 'mouse', buttons: 0 }));

  assert.deepEqual(a.pos, { x: 150, y: 130 });
  assert.equal(bus.points[1]!.y, origBusY + 30);
  assert.equal(ctrl.getHistory().undoCount, undoBeforeDrag + 1, 'drag coalesces into one undo step');

  ctrl.undo();
  assert.deepEqual(a.pos, { x: 100, y: 100 });
  assert.equal(bus.points[1]!.y, origBusY);

  // Drag empty space pans viewport.
  const vpBefore = ctrl.getViewport();
  ctrl.onPointerDown(ptr({ x: 400, y: 400, pointerType: 'mouse' }));
  ctrl.onPointerMove(ptr({ x: 440, y: 425, pointerType: 'mouse' }));
  ctrl.onPointerUp(ptr({ x: 440, y: 425, pointerType: 'mouse', buttons: 0 }));
  assert.deepEqual(ctrl.getViewport(), { panX: vpBefore.panX + 40, panY: vpBefore.panY + 25, zoom: 1 });
});

test('contour tool creates a contour and reparents enclosed nodes in one undo step', () => {
  const doc = createDocument();
  const inside = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 150, y: 150 } });
  const outside = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 350, y: 150 } });
  const ctrl = new EditorController(doc, { tool: 'contour' });

  ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 200, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 200, y: 200 }));
  ctrl.onPointerMove(ptr({ x: 100, y: 200 }));
  ctrl.onPointerUp(ptr({ x: 101, y: 102, buttons: 0 }));

  const contours = byKind(doc, 'contour');
  assert.equal(contours.length, 1);
  assert.equal(inside.parentId, contours[0]!.id);
  assert.equal(outside.parentId, NO_PARENT);

  ctrl.undo();
  assert.equal(byKind(doc, 'contour').length, 0);
  assert.equal(inside.parentId, NO_PARENT);
});

test('eraser tool cascades across swiped elements in a single undo step', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 50, y: 100 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 100 } });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });

  const ctrl = new EditorController(doc, { tool: 'eraser' });
  ctrl.onPointerDown(ptr({ x: 50, y: 100 }));
  ctrl.onPointerMove(ptr({ x: 200, y: 100 }));
  ctrl.onPointerUp(ptr({ x: 200, y: 100, buttons: 0 }));

  assert.equal(doc.elements.size, 0);
  ctrl.undo();
  assert.equal(doc.elements.size, 3);
  assert.deepEqual(validateDocument(doc), []);
});

test('default touchMode allows 1-finger drawing and element dragging without a stylus', () => {
  const doc = createDocument();
  const ctrl = new EditorController(doc, { tool: 'node' });
  assert.equal(ctrl.getTouchMode(), 'draw');

  ctrl.onPointerDown(ptr({ pointerId: 5, pointerType: 'touch', x: 120, y: 120 }));
  ctrl.onPointerUp(ptr({ pointerId: 5, pointerType: 'touch', x: 120, y: 120, buttons: 0 }));
  assert.equal(byKind(doc, 'node').length, 1);

  ctrl.setTool('select');
  ctrl.onPointerDown(ptr({ pointerId: 6, pointerType: 'touch', x: 120, y: 120 }));
  ctrl.onPointerMove(ptr({ pointerId: 6, pointerType: 'touch', x: 160, y: 150 }));
  ctrl.onPointerUp(ptr({ pointerId: 6, pointerType: 'touch', x: 160, y: 150, buttons: 0 }));
  assert.deepEqual(byKind(doc, 'node')[0]?.pos, { x: 160, y: 150 });
});

test('touch palm rejection, 2-finger pinch-zoom, and 2/3-finger tap undo/redo', () => {
  const doc = createDocument();
  const ctrl = new EditorController(doc, { tool: 'node', touchMode: 'pan' });

  // Active pen rejects touch events and cancels an ongoing touch pan.
  ctrl.onPointerDown(ptr({ pointerId: 10, pointerType: 'touch', x: 100, y: 100, timeStamp: 10 }));
  ctrl.onPointerMove(ptr({ pointerId: 10, pointerType: 'touch', x: 150, y: 120, timeStamp: 20 }));
  assert.deepEqual(ctrl.getViewport(), { panX: 50, panY: 20, zoom: 1 });

  ctrl.onPointerDown(ptr({ pointerId: 1, pointerType: 'pen', x: 200, y: 200, timeStamp: 30 }));
  // Touch move while pen is down must be ignored (palm rejection).
  ctrl.onPointerMove(ptr({ pointerId: 10, pointerType: 'touch', x: 300, y: 300, timeStamp: 40 }));
  assert.deepEqual(ctrl.getViewport(), { panX: 50, panY: 20, zoom: 1 });
  ctrl.onPointerUp(ptr({ pointerId: 1, pointerType: 'pen', x: 200, y: 200, buttons: 0, timeStamp: 50 }));
  ctrl.onPointerUp(ptr({ pointerId: 10, pointerType: 'touch', x: 300, y: 300, buttons: 0, timeStamp: 60 }));
  assert.equal(byKind(doc, 'node').length, 1);

  // Two-finger pinch-zoom (distance doubles from 100 to 200 around midpoint (200, 200)).
  ctrl.onPointerDown(ptr({ pointerId: 21, pointerType: 'touch', x: 150, y: 200, timeStamp: 200 }));
  ctrl.onPointerDown(ptr({ pointerId: 22, pointerType: 'touch', x: 250, y: 200, timeStamp: 205 }));
  ctrl.onPointerMove(ptr({ pointerId: 21, pointerType: 'touch', x: 100, y: 200, timeStamp: 250 }));
  ctrl.onPointerMove(ptr({ pointerId: 22, pointerType: 'touch', x: 300, y: 200, timeStamp: 255 }));
  assert.ok(ctrl.getViewport().zoom > 1.8);
  ctrl.onPointerUp(ptr({ pointerId: 21, pointerType: 'touch', x: 100, y: 200, buttons: 0, timeStamp: 600 }));
  ctrl.onPointerUp(ptr({ pointerId: 22, pointerType: 'touch', x: 300, y: 200, buttons: 0, timeStamp: 605 }));
  assert.equal(byKind(doc, 'node').length, 1, 'long pinch does not trigger multi-tap undo');

  // Quick 2-finger tap -> undo; quick 3-finger tap -> redo.
  ctrl.onPointerDown(ptr({ pointerId: 31, pointerType: 'touch', x: 100, y: 100, timeStamp: 1000 }));
  ctrl.onPointerDown(ptr({ pointerId: 32, pointerType: 'touch', x: 160, y: 100, timeStamp: 1010 }));
  ctrl.onPointerUp(ptr({ pointerId: 31, pointerType: 'touch', x: 102, y: 101, buttons: 0, timeStamp: 1090 }));
  ctrl.onPointerUp(ptr({ pointerId: 32, pointerType: 'touch', x: 161, y: 101, buttons: 0, timeStamp: 1100 }));
  assert.equal(byKind(doc, 'node').length, 0, '2-finger tap undoes');

  ctrl.onPointerDown(ptr({ pointerId: 41, pointerType: 'touch', x: 100, y: 100, timeStamp: 2000 }));
  ctrl.onPointerDown(ptr({ pointerId: 42, pointerType: 'touch', x: 150, y: 100, timeStamp: 2010 }));
  ctrl.onPointerDown(ptr({ pointerId: 43, pointerType: 'touch', x: 200, y: 100, timeStamp: 2020 }));
  ctrl.onPointerUp(ptr({ pointerId: 41, pointerType: 'touch', x: 100, y: 100, buttons: 0, timeStamp: 2090 }));
  ctrl.onPointerUp(ptr({ pointerId: 42, pointerType: 'touch', x: 150, y: 100, buttons: 0, timeStamp: 2095 }));
  ctrl.onPointerUp(ptr({ pointerId: 43, pointerType: 'touch', x: 200, y: 100, buttons: 0, timeStamp: 2100 }));
  assert.equal(byKind(doc, 'node').length, 1, '3-finger tap redoes');
});

test('mouse wheel zoom, Space/RMB pan, and keyboard shortcuts work cleanly', () => {
  const doc = createDocument();
  const ctrl = new EditorController(doc, { tool: 'node' });

  ctrl.onWheel({ x: 300, y: 200, deltaY: -120 });
  assert.ok(ctrl.getViewport().zoom > 1);

  // Space + LMB pans instead of creating a node.
  ctrl.onKeyDown({ key: ' ', code: 'Space' });
  const vpBefore = ctrl.getViewport();
  ctrl.onPointerDown(ptr({ pointerType: 'mouse', x: 100, y: 100, button: 0 }));
  ctrl.onPointerMove(ptr({ pointerType: 'mouse', x: 130, y: 115, button: 0 }));
  ctrl.onPointerUp(ptr({ pointerType: 'mouse', x: 130, y: 115, button: 0, buttons: 0 }));
  ctrl.onKeyUp({ key: ' ', code: 'Space' });
  assert.equal(byKind(doc, 'node').length, 0);
  assert.equal(ctrl.getViewport().panX, vpBefore.panX + 30);

  // Create node, rename/undo/redo/delete via keyboard shortcuts.
  ctrl.onPointerDown(ptr({ pointerType: 'mouse', x: 200, y: 200, button: 0 }));
  ctrl.onPointerUp(ptr({ pointerType: 'mouse', x: 200, y: 200, button: 0, buttons: 0 }));
  assert.equal(byKind(doc, 'node').length, 1);

  assert.equal(ctrl.onKeyDown({ key: 'z', ctrlKey: true }), true);
  assert.equal(byKind(doc, 'node').length, 0);
  assert.equal(ctrl.onKeyDown({ key: 'z', ctrlKey: true, shiftKey: true }), true);
  assert.equal(byKind(doc, 'node').length, 1);
  ctrl.select([byKind(doc, 'node')[0]!.id]);
  assert.equal(ctrl.onKeyDown({ key: 'Delete' }), true);
  assert.equal(byKind(doc, 'node').length, 0);

  assert.equal(ctrl.onKeyDown({ key: '3' }), true);
  assert.equal(ctrl.getTool(), 'pair');
  assert.equal(ctrl.onKeyDown({ key: 'Escape' }), false);
});

test('select tool drags existing pair bend vertex and pulls new bend from segment midpoint in one undo step each', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
  const pair = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });

  const ctrl = new EditorController(doc, { tool: 'select' });
  ctrl.select([pair.id]);

  // 1. Pull midpoint of straight pair (x=100, y=0) down to (100, 70) -> inserts 1 bend point in 1 undo step.
  ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 100, y: 0 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 100, y: 40 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 100, y: 70 }));
  ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 100, y: 70, buttons: 0 }));

  assert.equal(pair.points.length, 1);
  assert.deepEqual(pair.points[0], { x: 100, y: 70 });
  assert.equal(ctrl.getHistory().undoCount, 1);

  // 2. Drag the existing bend vertex from (100, 70) to (130, 90) -> moves ONLY that vertex in 1 undo step.
  ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 100, y: 70 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 115, y: 80 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 130, y: 90 }));
  ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 130, y: 90, buttons: 0 }));

  assert.deepEqual(pair.points, [{ x: 130, y: 90 }]);
  assert.equal(ctrl.getHistory().undoCount, 2);

  ctrl.undo();
  assert.deepEqual(pair.points, [{ x: 100, y: 70 }]);
  ctrl.undo();
  assert.deepEqual(pair.points, []);
});

test('select tool fires onElementTap on tap without drag, and suppresses it when dragged', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 }, systemIdtf: 'Sun' });
  const ctrl = new EditorController(doc, { tool: 'select' });

  const taps: string[] = [];
  ctrl.onElementTap((id) => taps.push(id));

  // Pure tap (micro jitter <= 5px) -> fires onElementTap and does NOT push a move command.
  ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 102, y: 101 }));
  ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 102, y: 101, buttons: 0 }));

  assert.deepEqual(taps, [a.id]);
  assert.equal(ctrl.getHistory().undoCount, 0);
  assert.deepEqual(a.pos, { x: 100, y: 100 });

  // Actual drag (> 5px) -> moves node and does NOT fire onElementTap.
  ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 100, y: 100 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 125, y: 100 }));
  ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 125, y: 100, buttons: 0 }));

  assert.deepEqual(taps, [a.id]);
  assert.deepEqual(a.pos, { x: 125, y: 100 });
  assert.equal(ctrl.getHistory().undoCount, 1);
});

test('eraser deletes only a bend vertex when tapped on it, and deletes whole pair when swiped across segment', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
  const pair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: b.id,
    points: [
      { x: 70, y: 60 },
      { x: 140, y: -40 },
    ],
  });

  const ctrl = new EditorController(doc, { tool: 'eraser' });

  // Tap on the first bend vertex (even without selecting the pair) -> removes only that vertex.
  ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 70, y: 60 }));
  ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 72, y: 61 }));
  ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 72, y: 61, buttons: 0 }));

  assert.equal(doc.elements.has(pair.id), true);
  assert.deepEqual(pair.points, [{ x: 140, y: -40 }]);

  ctrl.undo();
  assert.equal(pair.points.length, 2);

  // Swipe across the straight segment away from vertices -> deletes the whole pair.
  ctrl.onPointerDown(ptr({ pointerType: 'mouse', x: 35, y: 10 }));
  ctrl.onPointerMove(ptr({ pointerType: 'mouse', x: 35, y: 40 }));
  ctrl.onPointerUp(ptr({ pointerType: 'mouse', x: 35, y: 40, buttons: 0 }));

  assert.equal(doc.elements.has(pair.id), false);
});
