import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NO_PARENT,
  byKind,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  validateDocument,
} from '../src/core/document.ts';
import {
  AddElementCommand,
  MoveElementCommand,
  RemoveElementCommand,
  SetSystemIdtfCommand,
  buildNode,
} from '../src/core/commands.ts';
import { CompositeCommand, type ScgCommand } from '../src/core/history.ts';
import { computeSemanticDelta, projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { EditorController } from '../src/input/controller.ts';
import { DocumentSessionStore } from '../src/input/documentSessionStore.ts';
import { GeometryCache } from '../src/input/geometryCache.ts';
import { SelectionStore } from '../src/input/selectionStore.ts';
import type { PointerSample } from '../src/input/types.ts';
import { ViewportStore } from '../src/input/viewportStore.ts';
import { CONTOUR_SC_TYPE, ScType } from '../src/core/types.ts';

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

test('SelectionStore, ViewportStore, and GeometryCache manage headless state cleanly', () => {
  const selection = new SelectionStore();
  selection.select(['1', '2', 'missing'], (id) => id !== 'missing');
  assert.deepEqual([...selection.getSelectedIds()], ['1', '2']);
  assert.equal(selection.add('2'), false);
  assert.equal(selection.add('3'), true);
  selection.toggle('1');
  assert.deepEqual([...selection.getSelectedIds()], ['2', '3']);
  assert.equal(selection.setHoveredId('3'), true);
  assert.equal(selection.setHoveredId('3'), false);
  assert.equal(
    selection.prune((id) => id === '2'),
    true,
  );
  assert.deepEqual([...selection.getSelectedIds()], ['2']);
  assert.equal(selection.getHoveredId(), null);
  assert.equal(selection.clear(), true);
  assert.equal(selection.clear(), false);

  const vpStore = new ViewportStore(undefined, 800, 600);
  vpStore.panBy(40, -20);
  assert.deepEqual(vpStore.getViewport(), { panX: 40, panY: -20, zoom: 1 });
  vpStore.zoomAt({ x: 40, y: -20 }, 2);
  assert.equal(vpStore.getViewport().zoom, 2);
  assert.deepEqual(vpStore.screenToScene({ x: 40, y: -20 }), { x: 0, y: 0 });
  vpStore.setSurfaceSize(1000, 500);
  assert.deepEqual(vpStore.getSurfaceSize(), { width: 1000, height: 500 });
  const fitted = vpStore.fitBounds({ minX: 0, minY: 0, maxX: 200, maxY: 100 }, 50);
  assert.ok(fitted.zoom > 0);

  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 10 } });
  const cache = new GeometryCache();
  const g0 = cache.get(doc, 0);
  assert.equal(cache.get(doc, 0), g0);
  const g1 = cache.get(doc, 1);
  assert.notEqual(g1, g0);
  cache.invalidate();
  assert.notEqual(cache.get(doc, 1), g1);
});

test('DocumentSessionStore indexes ScAddrs, binds updates, and handles reassignment cleanly', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  a.scAddr = 101;

  const session = new DocumentSessionStore(doc);
  assert.equal(session.getElementIdByScAddr(101), a.id);
  assert.equal(session.getScAddrByElementId(a.id), 101);
  assert.equal(session.getRevision(), 0);

  // Binding same addr is a no-op; binding unknown element is ignored.
  assert.equal(
    session.bindScAddrs(
      new Map([
        [a.id, 101],
        ['missing', 999],
      ]),
    ),
    0,
  );
  assert.equal(session.getRevision(), 0);

  // Reassigning addr 101 from `a` to `b` clears `a.scAddr` and bumps revision once.
  assert.equal(session.bindScAddrs(new Map([[b.id, 101]])), 1);
  assert.equal(a.scAddr, undefined);
  assert.equal(b.scAddr, 101);
  assert.equal(session.getElementIdByScAddr(101), b.id);
  assert.equal(session.getScAddrByElementId(a.id), undefined);
  assert.equal(session.getRevision(), 1);
});

test('EditorController.applyExternalDelta handles nested creates, scAddr updates, cascade deletes, warnings, and optional undo', () => {
  const doc = createDocument();
  const existing = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'existing',
    mainIdtfs: { lang_ru: 'Старое', lang_en: 'Old' },
  });
  existing.scAddr = 500;
  const alias = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: existing.id,
    systemIdtf: 'existing',
  });
  createBus(doc, {
    ownerId: existing.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 50 },
    ],
  });

  const ctrl = new EditorController(doc);
  ctrl.select([existing.id]);
  let notifications = 0;
  ctrl.subscribe(() => {
    notifications++;
  });

  // 1. Empty delta is a no-op (no revision bump, no listener notification).
  const emptyRes = ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [] });
  assert.equal(emptyRes.changed, false);
  assert.equal(ctrl.getRevision(), 0);
  assert.equal(notifications, 0);

  // 2. Create nested contours (child listed before parent), nodes, pair, and pair-on-pair; update `existing` by scAddr fallback.
  const applyRes = ctrl.applyExternalDelta({
    created: [
      {
        id: 'c_inner',
        kind: 'contour',
        scType: CONTOUR_SC_TYPE,
        systemIdtf: 'inner_struct',
        mainIdtfs: {},
        parentId: 'c_outer',
        scAddr: 601,
      },
      {
        id: 'c_outer',
        kind: 'contour',
        scType: CONTOUR_SC_TYPE,
        systemIdtf: 'outer_struct',
        mainIdtfs: {},
        parentId: NO_PARENT,
        scAddr: 600,
      },
      {
        id: 'n_remote',
        kind: 'node',
        scType: ScType.ConstNodeClass.value,
        systemIdtf: 'concept_remote',
        mainIdtfs: { lang_ru: 'Удалённый' },
        parentId: 'c_inner',
        scAddr: 602,
      },
      {
        id: 'n_attr',
        kind: 'node',
        scType: ScType.ConstNodeRole.value,
        systemIdtf: 'rrel_1',
        mainIdtfs: {},
        parentId: NO_PARENT,
        scAddr: 603,
      },
      {
        id: 'p_attr',
        kind: 'pair',
        scType: ScType.ConstPermPosArc.value,
        systemIdtf: '',
        mainIdtfs: {},
        parentId: NO_PARENT,
        beginId: 'n_attr',
        endId: 'p_main',
        scAddr: 605,
      },
      {
        id: 'p_main',
        kind: 'pair',
        scType: ScType.ConstCommonArc.value,
        systemIdtf: '',
        mainIdtfs: {},
        parentId: 'c_inner',
        beginId: existing.id,
        endId: 'n_remote',
        scAddr: 604,
      },
      {
        id: 'p_bad',
        kind: 'pair',
        scType: ScType.ConstPermPosArc.value,
        systemIdtf: '',
        mainIdtfs: {},
        parentId: NO_PARENT,
        beginId: 'missing_a',
        endId: 'missing_b',
      },
    ],
    updated: [
      {
        id: 'remote_alias_id_not_local',
        kind: 'node',
        scType: ScType.ConstNodeNonRole.value,
        systemIdtf: 'nrel_updated',
        mainIdtfs: { lang_ru: 'Новое' },
        parentId: 'c_outer',
        scAddr: 500,
      },
    ],
    deletedIds: [],
  });

  assert.equal(applyRes.changed, true);
  assert.equal(applyRes.createdIds.length, 6);
  assert.deepEqual(applyRes.updatedIds, [existing.id]);
  assert.equal(applyRes.warnings.length, 1);
  assert.match(applyRes.warnings[0] ?? '', /unresolved endpoints/);
  assert.equal(ctrl.getHistory().undoCount, 0, 'default external delta does not pollute local undo stack');
  assert.equal(ctrl.getRevision(), 1);
  assert.equal(notifications, 1);
  assert.equal(existing.systemIdtf, 'nrel_updated');
  assert.deepEqual(existing.mainIdtfs, { lang_ru: 'Новое' });
  assert.equal(existing.scType, ScType.ConstNodeNonRole.value);
  assert.equal(existing.parentId, 'c_outer');
  assert.equal(ctrl.getSession().getElementIdByScAddr(604), 'p_main');
  assert.deepEqual(validateDocument(doc), []);

  // 3. Delete `existing` with `recordInHistory: true`: cascades to its visual alias, bus, and incident pairs, and prunes selection.
  const delRes = ctrl.applyExternalDelta(
    { created: [], updated: [], deletedIds: [existing.id] },
    { recordInHistory: true },
  );
  assert.equal(delRes.changed, true);
  assert.equal(doc.elements.has(existing.id), false);
  assert.equal(doc.elements.has(alias.id), false);
  assert.equal(doc.elements.has('p_main'), false);
  assert.equal(doc.elements.has('p_attr'), false);
  assert.equal(ctrl.getSelectedIds().size, 0);
  assert.equal(ctrl.getSession().getElementIdByScAddr(500), undefined);
  assert.equal(ctrl.getHistory().undoCount, 1);

  // Undo restores all deleted elements and ScAddr index cleanly.
  assert.equal(ctrl.undo(), true);
  assert.equal(doc.elements.has(existing.id), true);
  assert.equal(doc.elements.has(alias.id), true);
  assert.equal(ctrl.getSession().getElementIdByScAddr(500), existing.id);
});

test('DocumentSessionStore.bindScAddrs handles swaps and colliding addresses without losing bindings', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  a.scAddr = 100;
  b.scAddr = 200;

  const session = new DocumentSessionStore(doc);
  assert.equal(
    session.bindScAddrs(
      new Map([
        [a.id, 200],
        [b.id, 100],
      ]),
    ),
    2,
  );
  assert.equal(a.scAddr, 200);
  assert.equal(b.scAddr, 100);
  assert.equal(session.getElementIdByScAddr(200), a.id);
  assert.equal(session.getElementIdByScAddr(100), b.id);

  // Colliding target addr in the same batch: last writer wins and evicts the earlier element cleanly.
  assert.equal(
    session.bindScAddrs(
      new Map([
        [a.id, 500],
        [b.id, 500],
      ]),
    ),
    1,
  );
  assert.equal(a.scAddr, undefined);
  assert.equal(b.scAddr, 500);
  assert.equal(session.getElementIdByScAddr(500), b.id);
  assert.equal(session.getScAddrByElementId(a.id), undefined);
});

test('applyExternalDelta handles simultaneous delete+reparent, pair reconnect, cascade guard, and preserves bus/alias attachments', () => {
  const doc = createDocument();
  const cOld = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
    systemIdtf: 'c_old',
  });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', parentId: cOld.id });
  const nOrphan = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n_orphan', parentId: cOld.id });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2' });
  const nDead = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n_dead' });
  const b1 = createBus(doc, {
    ownerId: n1.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 50 },
    ],
  });
  const n2Alias = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', visualAliasOfId: n2.id });
  const pReconnect = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: nDead.id });
  const pCascade = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nDead.id, endId: n2.id });
  const pOnBus = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: b1.id, endId: n2Alias.id });

  const session = new DocumentSessionStore(doc);
  const pOnBusProj = projectDocumentSemantics(doc).elements.get(pOnBus.id)!;

  const res = session.applyExternalDelta(
    {
      created: [
        {
          id: 'c_new',
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: 'c_new',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
        {
          id: 'n3',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'n3',
          mainIdtfs: {},
          parentId: 'c_new',
        },
        {
          id: 'p_dangling',
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: n2.id,
          endId: pCascade.id,
        },
      ],
      updated: [
        {
          id: n1.id,
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'n1',
          mainIdtfs: {},
          parentId: 'c_new',
        },
        {
          id: pReconnect.id,
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: n1.id,
          endId: 'n3',
        },
        { ...pOnBusProj, scType: ScType.ConstCommonArc.value },
      ],
      deletedIds: [cOld.id, nDead.id],
    },
    { recordInHistory: true },
  );

  assert.equal(res.changed, true);
  assert.equal(n1.parentId, 'c_new', 'delete of c_old must not clobber explicit reparent into c_new');
  assert.equal(nOrphan.parentId, NO_PARENT, 'unmodified child of deleted contour reparents to root');
  assert.equal(doc.elements.has(pReconnect.id), true, 'reconnected pair must survive deletion of old endpoint');
  assert.equal(pReconnect.endId, 'n3');
  assert.equal(doc.elements.has(pCascade.id), false);
  assert.equal(res.deletedIds.includes(pCascade.id), true, 'deletedIds reports cascade-deleted incident pair');
  assert.equal(doc.elements.has('p_dangling'), false, 'new pair targeting cascade-deleted pair is rejected');
  assert.equal(res.warnings.length, 1);
  assert.equal(pOnBus.scType, ScType.ConstCommonArc.value);
  assert.equal(pOnBus.beginId, b1.id, 'unchanged semantic endpoint preserves bus attachment');
  assert.equal(pOnBus.endId, n2Alias.id, 'unchanged semantic endpoint preserves visual alias attachment');
  assert.deepEqual(validateDocument(doc), []);

  // Undo restores original contour membership, deleted elements, and pair endpoints cleanly.
  assert.equal(session.undo(), true);
  assert.equal(n1.parentId, cOld.id);
  assert.equal(nOrphan.parentId, cOld.id);
  assert.equal(pReconnect.endId, nDead.id);
  assert.equal(doc.elements.has(pCascade.id), true);
  assert.deepEqual(validateDocument(doc), []);
});

test('applyExternalDelta handles scAddr swaps, content+scType updates, contour inversions/cycles, kind guards, and kind replacement', () => {
  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
    systemIdtf: 'c1',
  });
  const c2 = createContour(doc, {
    points: [
      { x: 10, y: 10 },
      { x: 90, y: 10 },
      { x: 90, y: 90 },
    ],
    systemIdtf: 'c2',
    parentId: c1.id,
  });
  const nLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'lnk',
    content: { kind: 'string', data: 'hello', mimeType: 'text/plain', fileName: '', visible: true },
  });
  const nOther = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'other' });
  const nThird = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'third' });
  nLink.scAddr = 100;
  nOther.scAddr = 200;
  nThird.scAddr = 300;

  const session = new DocumentSessionStore(doc);

  // 1. Valid contour inversion (`c1` listed before `c2`), scAddr swap, clearing link content while keeping ConstNodeLink,
  //    remote-id remapping into newly created pair, kind mismatch guard, and duplicate created id guard.
  const res = session.applyExternalDelta(
    {
      created: [
        {
          id: 'dup_node',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'dup_a',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 700,
        },
        {
          id: 'dup_node',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'dup_b',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
        {
          id: 'p_remapped',
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: 'remote_third_id',
          endId: 'dup_node',
        },
      ],
      updated: [
        { id: c1.id, kind: 'contour', scType: CONTOUR_SC_TYPE, systemIdtf: 'c1', mainIdtfs: {}, parentId: c2.id },
        { id: c2.id, kind: 'contour', scType: CONTOUR_SC_TYPE, systemIdtf: 'c2', mainIdtfs: {}, parentId: NO_PARENT },
        {
          id: nLink.id,
          kind: 'node',
          scType: ScType.ConstNodeLink.value,
          systemIdtf: 'lnk',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 200,
          content: { kind: 'empty', data: '', mimeType: '', fileName: '', visible: true },
        },
        {
          id: nOther.id,
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'other_renamed',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 100,
        },
        {
          id: 'remote_third_id',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'third_renamed',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 300,
        },
        {
          id: nOther.id,
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: 'must_not_apply',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: nLink.id,
          endId: nOther.id,
        },
      ],
      deletedIds: [],
    },
    { recordInHistory: true },
  );

  assert.equal(c2.parentId, NO_PARENT);
  assert.equal(c1.parentId, c2.id);
  assert.equal(nLink.content.kind, 'empty');
  assert.equal(nLink.scType, ScType.ConstNodeLink.value, 'clearing content must not strip explicit ConstNodeLink');
  assert.equal(nLink.scAddr, 200);
  assert.equal(nOther.scAddr, 100);
  assert.equal(nOther.systemIdtf, 'other_renamed', 'kind mismatch must not clobber valid update');
  assert.equal(nThird.systemIdtf, 'third_renamed');
  assert.equal(session.getElementIdByScAddr(200), nLink.id);
  assert.equal(session.getElementIdByScAddr(100), nOther.id);
  const remappedPair = doc.elements.get('p_remapped');
  assert.equal(remappedPair?.kind, 'pair');
  if (remappedPair?.kind === 'pair') assert.equal(remappedPair.beginId, nThird.id);
  assert.equal(res.warnings.filter((w) => /duplicate element id/i.test(w)).length, 1);
  assert.equal(res.warnings.filter((w) => /kind mismatch/i.test(w)).length, 1);
  assert.deepEqual(validateDocument(doc), []);

  // Undo restores contour hierarchy, scAddrs, and link content + type cleanly.
  assert.equal(session.undo(), true);
  assert.equal(c1.parentId, NO_PARENT);
  assert.equal(c2.parentId, c1.id);
  assert.equal(nLink.scAddr, 100);
  assert.equal(nOther.scAddr, 200);
  assert.equal(nLink.content.data, 'hello');
  assert.equal(nLink.scType, ScType.ConstNodeLink.value);

  // 2. Malformed contour cycle warns and normalizes instead of throwing.
  const cycRes = session.applyExternalDelta({
    created: [],
    updated: [
      { id: c1.id, kind: 'contour', scType: CONTOUR_SC_TYPE, systemIdtf: 'c1', mainIdtfs: {}, parentId: c2.id },
    ],
    deletedIds: [],
  });
  assert.equal(cycRes.warnings.filter((w) => /cycle/i.test(w)).length, 1);
  assert.equal(c1.parentId, NO_PARENT);

  // 3. Same-ID semantic kind replacement round-trip via `computeSemanticDelta`.
  const prevDoc = createDocument();
  createNode(prevDoc, { scType: ScType.ConstNode.value, systemIdtf: 'replaced' });
  const nextDoc = createDocument();
  createContour(nextDoc, {
    points: [
      { x: 0, y: 0 },
      { x: 80, y: 0 },
      { x: 80, y: 80 },
    ],
    systemIdtf: 'replaced',
  });
  const replaceDelta = computeSemanticDelta(projectDocumentSemantics(prevDoc), projectDocumentSemantics(nextDoc));
  const replaceSession = new DocumentSessionStore(prevDoc);
  const replaceRes = replaceSession.applyExternalDelta(replaceDelta, { recordInHistory: true });
  assert.equal(replaceRes.changed, true);
  assert.equal(prevDoc.elements.get('1')?.kind, 'contour');
  assert.equal(replaceSession.undo(), true);
  assert.equal(prevDoc.elements.get('1')?.kind, 'node');
});

test('applyExternalDelta handles recycled scAddrs, reserved IDs, invalid created langs, and contour moves across deleted parents', () => {
  // 1. Reserved/empty IDs and invalid language keys on created elements warn cleanly without throwing.
  const guardDoc = createDocument();
  const guardStore = new DocumentSessionStore(guardDoc);
  const guardRes = guardStore.applyExternalDelta({
    created: [
      { id: NO_PARENT, kind: 'node', scType: ScType.ConstNode.value, systemIdtf: 'bad0', mainIdtfs: {}, parentId: '0' },
      { id: '', kind: 'node', scType: ScType.ConstNode.value, systemIdtf: 'empty', mainIdtfs: {}, parentId: '0' },
      {
        id: 'n_lang',
        kind: 'node',
        scType: ScType.ConstNode.value,
        systemIdtf: 'ok',
        mainIdtfs: { 'bad lang': 'skip', lang_ru: 'Узел' },
        parentId: NO_PARENT,
      },
    ],
    updated: [],
    deletedIds: [],
  });
  assert.deepEqual(guardRes.createdIds, ['n_lang']);
  assert.deepEqual(guardDoc.elements.get('n_lang')?.mainIdtfs, { lang_ru: 'Узел' });
  assert.equal(guardRes.warnings.length, 3);

  // 2. Recycled scAddr from explicit delete AND from cascade-deleted pair creates the new element instead of dropping it.
  const recDoc = createDocument();
  const cOld = createContour(recDoc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
    systemIdtf: 'old_c',
  });
  cOld.scAddr = 200;
  const nDead = createNode(recDoc, { scType: ScType.ConstNode.value, systemIdtf: 'dead' });
  const nKeep = createNode(recDoc, { scType: ScType.ConstNode.value, systemIdtf: 'keep' });
  const pDoomed = createPair(recDoc, { scType: ScType.ConstPermPosArc.value, beginId: nDead.id, endId: nKeep.id });
  pDoomed.scAddr = 300;
  const recStore = new DocumentSessionStore(recDoc);
  const recRes = recStore.applyExternalDelta(
    {
      created: [
        {
          id: 'c_new',
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: 'new_c',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 200,
        },
        {
          id: 'n_recycled',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'recycled',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 300,
        },
      ],
      updated: [],
      deletedIds: [cOld.id, nDead.id],
    },
    { recordInHistory: true },
  );
  assert.equal(recRes.warnings.length, 0);
  assert.deepEqual(recRes.createdIds, ['c_new', 'n_recycled']);
  assert.equal(recStore.getElementIdByScAddr(200), 'c_new');
  assert.equal(recStore.getElementIdByScAddr(300), 'n_recycled');
  assert.equal(recDoc.elements.has(pDoomed.id), false);
  assert.deepEqual(validateDocument(recDoc), []);
  assert.equal(recStore.undo(), true);
  assert.equal(recStore.getElementIdByScAddr(200), cOld.id);
  assert.equal(recStore.getElementIdByScAddr(300), pDoomed.id);

  // 3. Acyclic and cyclic contour reparenting across an intermediate deleted contour (`c2 -> cDel -> c1`).
  const makeChain = () => {
    const d = createDocument();
    const c2 = createContour(d, {
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
    });
    const cDel = createContour(d, {
      points: [
        { x: 0, y: 0 },
        { x: 80, y: 0 },
        { x: 80, y: 80 },
      ],
      parentId: c2.id,
    });
    const c1 = createContour(d, {
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 50, y: 50 },
      ],
      parentId: cDel.id,
    });
    return { d, c2, cDel, c1, s: new DocumentSessionStore(d) };
  };

  const acyclic = makeChain();
  const acRes = acyclic.s.applyExternalDelta(
    {
      created: [],
      updated: [
        {
          id: acyclic.c2.id,
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: acyclic.c1.id,
        },
        {
          id: acyclic.c1.id,
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
      ],
      deletedIds: [acyclic.cDel.id],
    },
    { recordInHistory: true },
  );
  assert.equal(acRes.warnings.length, 0);
  assert.equal(acyclic.c1.parentId, NO_PARENT);
  assert.equal(acyclic.c2.parentId, acyclic.c1.id);
  assert.deepEqual(validateDocument(acyclic.d), []);
  assert.equal(acyclic.s.undo(), true);
  assert.deepEqual(validateDocument(acyclic.d), []);

  const cyclic = makeChain();
  const cycRes = cyclic.s.applyExternalDelta(
    {
      created: [],
      updated: [
        {
          id: cyclic.c2.id,
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: cyclic.c1.id,
        },
      ],
      deletedIds: [cyclic.cDel.id],
    },
    { recordInHistory: true },
  );
  assert.equal(cycRes.warnings.filter((w) => /cycle/i.test(w)).length, 1);
  assert.equal(cyclic.c2.parentId, NO_PARENT);
  assert.equal(cyclic.c1.parentId, cyclic.c2.id);
  assert.deepEqual(validateDocument(cyclic.d), []);
  assert.equal(cyclic.s.undo(), true);
  assert.deepEqual(validateDocument(cyclic.d), []);
});

test('applyExternalDelta disjoint pre/final cascade deletes, pair rescue on recreate, and session/selection invariants', () => {
  // 1. Pair connecting a recreated contour (Phase 1) and a deleted node (Phase 4) + pair inside deleted contour.
  const doc = createDocument();
  const cOuter = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
    ],
  });
  const cDel = createContour(doc, {
    points: [
      { x: 10, y: 10 },
      { x: 190, y: 10 },
      { x: 190, y: 190 },
    ],
    parentId: cOuter.id,
  });
  const cRec = createContour(doc, {
    points: [
      { x: 20, y: 20 },
      { x: 80, y: 20 },
      { x: 80, y: 80 },
    ],
    parentId: cDel.id,
  });
  const nDead = createNode(doc, { scType: ScType.ConstNode.value, parentId: cDel.id });
  const nSurv = createNode(doc, { scType: ScType.ConstNode.value, parentId: cDel.id });
  const nTarget = createNode(doc, { scType: ScType.ConstNode.value });
  const pShared = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: cRec.id,
    endId: nDead.id,
    parentId: cDel.id,
  });
  const pRescued = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: cRec.id, endId: nTarget.id });

  const store = new DocumentSessionStore(doc);
  const res = store.applyExternalDelta(
    {
      created: [
        {
          id: cRec.id,
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'rec_root',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
      ],
      updated: [
        {
          id: pRescued.id,
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: nSurv.id,
          endId: nTarget.id,
        },
      ],
      deletedIds: [cRec.id, nDead.id, cDel.id],
    },
    { recordInHistory: true },
  );
  assert.equal(res.warnings.length, 0);
  assert.equal(doc.elements.get(cRec.id)?.kind, 'node');
  assert.equal(doc.elements.get(cRec.id)?.parentId, NO_PARENT);
  assert.equal(doc.elements.has(pShared.id), false);
  assert.equal(doc.elements.has(pRescued.id), true);
  assert.equal(pRescued.beginId, nSurv.id);
  assert.equal(nSurv.parentId, cOuter.id);
  assert.deepEqual(validateDocument(doc), []);
  assert.equal(store.undo(), true);
  assert.equal(doc.elements.get(cRec.id)?.kind, 'contour');
  assert.equal(doc.elements.has(pShared.id), true);
  assert.equal(pRescued.beginId, cRec.id);
  assert.deepEqual(validateDocument(doc), []);

  // 2. Duplicate scAddr on load maintains 1-to-1 bijection in index; toggleSelection ignores ghost IDs.
  const dupDoc = createDocument();
  const a = createNode(dupDoc, { scType: ScType.ConstNode.value });
  const b = createNode(dupDoc, { scType: ScType.ConstNode.value });
  a.scAddr = 900;
  b.scAddr = 900;
  const ctrl = new EditorController(dupDoc);
  assert.equal(ctrl.getSession().getElementIdByScAddr(900), b.id);
  assert.equal(ctrl.getSession().getScAddrByElementId(a.id), undefined);
  assert.equal(ctrl.getSession().getScAddrByElementId(b.id), 900);
  ctrl.toggleSelection('ghost_id');
  assert.equal(ctrl.getSelectedIds().size, 0);
});

test('unbindScAddrs clears selected or all bound ScAddrs and keeps index, revision, and notifications accurate', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
  a.scAddr = 101;
  b.scAddr = 202;

  const ctrl = new EditorController(doc);
  let notifications = 0;
  ctrl.subscribe(() => {
    notifications++;
  });

  // Selective unbind ignores unbound and missing ids.
  assert.equal(ctrl.unbindScAddrs([a.id, c.id, 'missing']), 1);
  assert.equal(a.scAddr, undefined);
  assert.equal(b.scAddr, 202);
  assert.equal(ctrl.getSession().getElementIdByScAddr(101), undefined);
  assert.equal(ctrl.getSession().getElementIdByScAddr(202), b.id);
  assert.equal(ctrl.getRevision(), 1);
  assert.equal(notifications, 1);

  // Full unbind (no args) clears remaining bindings.
  assert.equal(ctrl.unbindScAddrs(), 1);
  assert.equal(b.scAddr, undefined);
  assert.equal(ctrl.getSession().getElementIdsByScAddr().size, 0);
  assert.equal(ctrl.getRevision(), 2);
  assert.equal(notifications, 2);

  // Repeating unbind when nothing is bound is a strict no-op.
  assert.equal(ctrl.unbindScAddrs(), 0);
  assert.equal(ctrl.getRevision(), 2);
  assert.equal(notifications, 2);
});

test('applyExternalDelta safely invalidates conflicting CommandHistory entries and preserves non-conflicting undo', () => {
  const doc = createDocument();
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', pos: { x: 10, y: 10 } });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', pos: { x: 100, y: 10 } });
  const ctrl = new EditorController(doc);

  // Local edit on `n1`.
  ctrl.executeCommand(new MoveElementCommand(n1.id, 30, 0));
  assert.equal(ctrl.getHistory().undoCount, 1);

  // 1. Unrelated external create does NOT invalidate local undo history.
  const unrelatedRes = ctrl.applyExternalDelta({
    created: [
      {
        id: 'n_remote',
        kind: 'node',
        scType: ScType.ConstNode.value,
        systemIdtf: 'remote',
        mainIdtfs: {},
        parentId: NO_PARENT,
      },
    ],
    updated: [],
    deletedIds: [],
  });
  assert.equal(unrelatedRes.changed, true);
  assert.equal(unrelatedRes.historyReset, false);
  assert.deepEqual(unrelatedRes.historyConflictIds, []);
  assert.equal(ctrl.getHistory().undoCount, 1);

  // 2. External update on `n1` conflicts with local undo stack -> clears history so Ctrl+Z never clobbers/crashes.
  const updateConflict = ctrl.applyExternalDelta({
    created: [],
    updated: [
      {
        id: n1.id,
        kind: 'node',
        scType: ScType.ConstNode.value,
        systemIdtf: 'n1_from_server',
        mainIdtfs: {},
        parentId: NO_PARENT,
      },
    ],
    deletedIds: [],
  });
  assert.equal(updateConflict.historyReset, true);
  assert.deepEqual(updateConflict.historyConflictIds, [n1.id]);
  assert.equal(ctrl.getHistory().undoCount, 0);
  assert.equal(ctrl.undo(), false);

  // 3. External delete of an element referenced on undoStack -> clears history so Ctrl+Z never throws!
  ctrl.executeCommand(new SetSystemIdtfCommand(n2.id, 'n2_local'));
  const deleteConflict = ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [n2.id] });
  assert.equal(deleteConflict.historyReset, true);
  assert.deepEqual(deleteConflict.historyConflictIds, [n2.id]);
  assert.equal(ctrl.undo(), false);

  // 4. External delete of an element referenced on redoStack -> clears redoStack so Ctrl+Shift+Z never throws!
  ctrl.executeCommand(new MoveElementCommand(n1.id, 15, 0));
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getHistory().redoCount, 1);
  const redoConflict = ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [n1.id] });
  assert.equal(redoConflict.historyReset, true);
  assert.deepEqual(redoConflict.historyConflictIds, [n1.id]);
  assert.equal(ctrl.redo(), false);

  // 5. Opaque custom command (without getAffectedElementIds) inside a CompositeCommand is conservatively invalidated.
  const opaqueCmd: ScgCommand = {
    label: 'Opaque custom',
    execute() {},
    undo() {
      throw new Error('must not be called after conflict clear');
    },
  };
  ctrl.executeCommand(
    new CompositeCommand('Mixed tracked + opaque', [new MoveElementCommand('n_remote', 5, 0), opaqueCmd]),
  );
  const opaqueConflict = ctrl.applyExternalDelta({
    created: [
      {
        id: 'n_after_opaque',
        kind: 'node',
        scType: ScType.ConstNode.value,
        systemIdtf: 'after_opaque',
        mainIdtfs: {},
        parentId: NO_PARENT,
      },
    ],
    updated: [],
    deletedIds: [],
  });
  assert.equal(opaqueConflict.historyReset, true);
  assert.equal(ctrl.undo(), false);
});

test('applyExternalDelta distinguishes non-conflicting references from structural, alias, and id-recreation undo conflicts', () => {
  // 1. Non-structural edit on `n1` is PRESERVED when external delta attaches a new neighbor pair to `n1`.
  {
    const doc = createDocument();
    const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', pos: { x: 10, y: 10 } });
    const ctrl = new EditorController(doc);
    ctrl.executeCommand(new MoveElementCommand(n1.id, 30, 0));

    const res = ctrl.applyExternalDelta({
      created: [
        {
          id: 'n_agent',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'agent_node',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
        {
          id: 'p_agent',
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: n1.id,
          endId: 'n_agent',
        },
      ],
      updated: [],
      deletedIds: [],
    });
    assert.equal(res.changed, true);
    assert.equal(res.historyReset, false);
    assert.deepEqual(res.historyConflictIds, []);
    assert.equal(ctrl.undo(), true);
    assert.deepEqual(n1.pos, { x: 10, y: 10 });
    assert.deepEqual(validateDocument(doc), []);
  }

  // 2. Structural `AddElementCommand(n1)` IS invalidated when external delta attaches a new pair to `n1` (prevents dangling pair on undo).
  {
    const doc = createDocument();
    const ctrl = new EditorController(doc);
    const localNode = buildNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'local_new' });
    ctrl.executeCommand(new AddElementCommand(localNode));

    const res = ctrl.applyExternalDelta({
      created: [
        {
          id: 'n_remote',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'remote',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
        {
          id: 'p_attach',
          kind: 'pair',
          scType: ScType.ConstPermPosArc.value,
          systemIdtf: '',
          mainIdtfs: {},
          parentId: NO_PARENT,
          beginId: localNode.id,
          endId: 'n_remote',
        },
      ],
      updated: [],
      deletedIds: [],
    });
    assert.equal(res.historyReset, true);
    assert.deepEqual(res.historyConflictIds, [localNode.id]);
    assert.equal(ctrl.undo(), false);
    assert.deepEqual(validateDocument(doc), []);
  }

  // 3. `RemoveElementCommand(alias)` IS invalidated when external delta deletes `hub` (prevents dangling `visualAliasOfId` on undo).
  {
    const doc = createDocument();
    const hub = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'hub' });
    const alias = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'hub', visualAliasOfId: hub.id });
    const ctrl = new EditorController(doc);
    ctrl.executeCommand(new RemoveElementCommand(alias.id));

    const res = ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [hub.id] });
    assert.equal(res.historyReset, true);
    assert.deepEqual(res.historyConflictIds, [hub.id]);
    assert.equal(ctrl.undo(), false);
    assert.deepEqual(validateDocument(doc), []);
  }

  // 4. `RemoveElementCommand(n1)` IS invalidated when external delta recreates the same id `n1` (prevents duplicate-id throw on undo).
  {
    const doc = createDocument();
    const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1' });
    const ctrl = new EditorController(doc);
    ctrl.executeCommand(new RemoveElementCommand(n1.id));

    const res = ctrl.applyExternalDelta({
      created: [
        {
          id: n1.id,
          kind: 'node',
          scType: ScType.ConstNodeClass.value,
          systemIdtf: 'n1_recreated',
          mainIdtfs: {},
          parentId: NO_PARENT,
        },
      ],
      updated: [],
      deletedIds: [],
    });
    assert.equal(res.historyReset, true);
    assert.deepEqual(res.historyConflictIds, [n1.id]);
    assert.equal(ctrl.undo(), false);
    assert.deepEqual(validateDocument(doc), []);
  }
});

test('EditorController.applyExternalDelta cancels active PointerRouter gestures targeting deleted elements without throwing', () => {
  // 1. Active `drag` gesture on deleted node -> gesture cancelled, subsequent move/up do not throw.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const other = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 300, y: 100 } });
    const ctrl = new EditorController(doc, { tool: 'select' });

    ctrl.onPointerDown(ptr({ pointerType: 'mouse', x: 100, y: 100 }));
    assert.equal(ctrl.getGesture()?.mode, 'drag');

    // Deleting an unrelated element keeps the drag gesture alive.
    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [other.id] });
    assert.equal(ctrl.getGesture()?.mode, 'drag');

    // Deleting the dragged node resets the active gesture to null.
    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [a.id] });
    assert.equal(ctrl.getGesture(), null);
    assert.doesNotThrow(() => {
      ctrl.onPointerMove(ptr({ pointerType: 'mouse', x: 150, y: 140 }));
      ctrl.onPointerUp(ptr({ pointerType: 'mouse', x: 150, y: 140, buttons: 0 }));
    });
  }

  // 2. Active `vertex` gesture on deleted pair -> cancelled safely.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
    const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
    const pair = createPair(doc, {
      scType: ScType.ConstCommonArc.value,
      beginId: a.id,
      endId: b.id,
      points: [{ x: 100, y: 50 }],
    });
    const ctrl = new EditorController(doc, { tool: 'select' });
    ctrl.select([pair.id]);
    ctrl.onPointerDown(ptr({ pointerType: 'touch', x: 100, y: 50 }));
    assert.equal(ctrl.getGesture()?.mode, 'vertex');

    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [pair.id] });
    assert.equal(ctrl.getGesture(), null);
    assert.doesNotThrow(() => {
      ctrl.onPointerMove(ptr({ pointerType: 'touch', x: 120, y: 80 }));
      ctrl.onPointerUp(ptr({ pointerType: 'touch', x: 120, y: 80, buttons: 0 }));
    });
  }

  // 3. Active `pair` gesture snapped to deleted node -> cancelled safely (no dangling pair created).
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 50, y: 50 } });
    const ctrl = new EditorController(doc, { tool: 'pair' });
    ctrl.onPointerDown(ptr({ x: 50, y: 50 }));
    assert.equal(ctrl.getGesture()?.mode, 'pair');

    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [a.id] });
    assert.equal(ctrl.getGesture(), null);
    ctrl.onPointerUp(ptr({ x: 200, y: 50, buttons: 0 }));
    assert.equal(byKind(doc, 'pair').length, 0);
  }

  // 4. Active `bus` gesture on deleted owner node -> cancelled safely (no dangling bus created).
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const ctrl = new EditorController(doc, { tool: 'bus' });
    ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
    assert.equal(ctrl.getGesture()?.mode, 'bus');

    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [a.id] });
    assert.equal(ctrl.getGesture(), null);
    ctrl.onPointerUp(ptr({ x: 100, y: 200, buttons: 0 }));
    assert.equal(byKind(doc, 'bus').length, 0);
  }

  // 5. Active `eraser` gesture referencing deleted element -> cancelled safely.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } });
    const ctrl = new EditorController(doc, { tool: 'eraser' });
    ctrl.onPointerDown(ptr({ x: 100, y: 100 }));
    assert.equal(ctrl.getGesture()?.mode, 'eraser');

    ctrl.applyExternalDelta({ created: [], updated: [], deletedIds: [a.id] });
    assert.equal(ctrl.getGesture(), null);
    assert.doesNotThrow(() => {
      ctrl.onPointerUp(ptr({ x: 100, y: 100, buttons: 0 }));
    });
  }
});
