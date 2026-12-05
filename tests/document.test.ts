import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NO_PARENT,
  addElement,
  busOfNode,
  byKind,
  childrenOf,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  getElement,
  nextId,
  validateDocument,
} from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';

const SQUARE = [
  { x: -10, y: -10 },
  { x: 110, y: -10 },
  { x: 110, y: 90 },
  { x: -10, y: 90 },
];

test('a new document is empty, GWF 2.0 in UTF-8', () => {
  const document = createDocument();
  assert.equal(document.elements.size, 0);
  assert.equal(document.version, '2.0');
  assert.equal(document.encoding, 'utf-8');
  assert.deepEqual(createDocument({ version: '1.6', encoding: 'windows-1251' }).version, '1.6');
});

test('new objects get counted-up ids and default style', () => {
  const document = createDocument();
  const node = createNode(document, {
    scType: ScType.ConstNode.value,
    mainIdtfs: { lang_ru: 'узел' },
    pos: { x: 5, y: 7 },
  });
  const bus = createBus(document, {
    ownerId: node.id,
    points: [
      { x: 6, y: 7 },
      { x: 40, y: 7 },
    ],
  });
  const pair = createPair(document, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: node.id });
  const contour = createContour(document, { points: SQUARE, mainIdtfs: { lang_ru: 'контур' } });
  assert.deepEqual([node.id, bus.id, pair.id, contour.id], ['1', '2', '3', '4']);
  assert.equal(nextId(document), '5');
  assert.equal(getElement(document, '2'), bus);

  assert.deepEqual(node, {
    kind: 'node',
    id: '1',
    systemIdtf: '',
    mainIdtfs: { lang_ru: 'узел' },
    parentId: NO_PARENT,
    shapeColor: 0,
    text: { font: 'Arial', fontSize: 12 },
    scType: ScType.ConstNode.value,
    pos: { x: 5, y: 7 },
    content: { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' },
    idtfPos: 0,
  });
  assert.equal(pair.beginDot, 0);
  assert.deepEqual(pair.points, []);
  assert.equal(contour.parentId, NO_PARENT);
});

test('ids never collide with the pointer-like ids of loaded files', () => {
  const document = createDocument();
  const loaded = createNode(document, { scType: ScType.ConstNode.value });
  loaded.id = '88678056';
  document.elements.clear();
  addElement(document, loaded);
  assert.equal(nextId(document), '88678057');
});

test('ids must be unique and "0" stays reserved', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  assert.throws(() => addElement(document, node), /Duplicate element id "1"/);
  assert.throws(() => addElement(document, { ...node, id: '0' }), /reserved/);
});

test('shapes need their minimum number of points', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  assert.throws(() => createBus(document, { ownerId: node.id, points: [{ x: 0, y: 0 }] }), /at least two points/);
  assert.throws(() => createContour(document, { points: SQUARE.slice(0, 2) }), /at least three points/);
});

test('bus points are copied, so later edits of the input do not move the bus', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  const first = { x: 0, y: 0 };
  const bus = createBus(document, { ownerId: node.id, points: [first, { x: 10, y: 0 }] });
  first.x = 99;
  assert.equal(bus.points[0]?.x, 0);
});

test('queries: by kind, by contour, bus of a node', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value });
  const b = createNode(document, { scType: ScType.ConstNode.value });
  const bus = createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const contour = createContour(document, { points: SQUARE });
  const inner = createNode(document, { scType: ScType.ConstNode.value, parentId: contour.id });
  const pair = createPair(document, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: inner.id,
    parentId: contour.id,
  });

  assert.deepEqual(
    byKind(document, 'node').map((node) => node.id),
    [a.id, b.id, inner.id],
  );
  assert.deepEqual(byKind(document, 'bus'), [bus]);
  assert.equal(byKind(document, 'contour').length, 1);
  assert.equal(byKind(document, 'pair').length, 1);
  assert.deepEqual(
    childrenOf(document, contour.id).map((element) => element.id),
    [inner.id, pair.id],
  );
  assert.deepEqual(
    childrenOf(document, NO_PARENT).map((element) => element.id),
    [a.id, b.id, bus.id, contour.id],
  );
  assert.equal(busOfNode(document, a.id), bus);
  assert.equal(busOfNode(document, b.id), undefined);
});

test('a clean document validates without issues', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value });
  const b = createNode(document, { scType: ScType.ConstNode.value });
  const bus = createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const contour = createContour(document, { points: SQUARE });
  createPair(document, {
    scType: ScType.ConstPermPosArc.value,
    beginId: bus.id,
    endId: contour.id,
    parentId: contour.id,
  });
  createPair(document, { scType: ScType.ConstCommonEdge.value, beginId: a.id, endId: b.id });
  assert.deepEqual(validateDocument(document), []);
});

test('validation names every broken reference and malformed shape', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value }); // 1
  const b = createNode(document, { scType: ScType.ConstNode.value }); // 2
  const contour = createContour(document, { points: SQUARE }); // 3
  createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  }); // 4

  createPair(document, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: '999' }); // 5: end is missing
  createPair(document, { scType: ScType.ConstCommonArc.value, beginId: '888', endId: b.id }); // 6: begin is missing
  createBus(document, {
    ownerId: '777',
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 7: owner is missing
  createBus(document, {
    ownerId: contour.id,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 8: owner is not a node
  createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 9: a already has bus 4
  createNode(document, { scType: ScType.ConstNode.value, parentId: b.id }); // 10: parent is a node
  createNode(document, { scType: ScType.ConstNode.value, parentId: '666' }); // 11: parent is missing
  const tiny = createContour(document, { points: SQUARE }); // 12: fewer than three points
  tiny.points = [];
  const self = createContour(document, { points: SQUARE }); // 13: contains itself
  self.parentId = self.id;

  // Issues come in document order, one object at a time.
  assert.deepEqual(validateDocument(document), [
    { elementId: '5', message: 'end object "999" does not exist' },
    { elementId: '6', message: 'begin object "888" does not exist' },
    { elementId: '7', message: 'owner node "777" does not exist' },
    { elementId: '8', message: 'owner "3" is a contour, not a node' },
    { elementId: '9', message: 'owner node "1" already has bus "4"' },
    { elementId: '10', message: 'parent "2" is a node, not a contour' },
    { elementId: '11', message: 'parent "666" does not exist' },
    { elementId: '12', message: 'has fewer than three points' },
    { elementId: '13', message: 'contains itself' },
  ]);
});
