import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AddElementCommand,
  MoveElementCommand,
  MoveVertexCommand,
  ReconnectPairCommand,
  RemoveElementCommand,
  ReversePairCommand,
  SetContentCommand,
  SetMainIdtfCommand,
  SetNodeTypeCommand,
  SetPairTypeCommand,
  SetParentCommand,
  SetPointsCommand,
  SetSystemIdtfCommand,
  buildBus,
  buildContour,
  buildNode,
  buildPair,
  createDeleteCommand,
} from '../src/core/commands.ts';
import {
  NO_PARENT,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  validateDocument,
} from '../src/core/document.ts';
import { CommandHistory, cloneElement } from '../src/core/history.ts';
import type { GwfDocumentMeta, ScgDocument, ScgElement } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { GWF_LEGACY_TYPE_KEY } from '../src/serialization/gwf/format.ts';

const SQUARE = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

function snapshotDoc(doc: ScgDocument): { gwf: GwfDocumentMeta | undefined; elements: [string, ScgElement][] } {
  return {
    gwf: doc.gwf !== undefined ? { ...doc.gwf } : undefined,
    elements: [...doc.elements.entries()]
      .sort(([idA], [idB]) => idA.localeCompare(idB))
      .map(([id, el]) => [id, cloneElement(el)]),
  };
}

test('non-mutating builders create valid elements without touching the document', () => {
  const doc = createDocument();
  const n1 = buildNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 10, y: 20 } });
  assert.equal(doc.elements.size, 0);
  assert.equal(n1.id, '1');

  const n2 = buildNode(doc, { scType: ScType.VarNodeSuperclass.value, systemIdtf: '_b' }, '42');
  assert.equal(n2.id, '42');

  const pair = buildPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: n1.id,
    endId: n2.id,
    points: [{ x: 5, y: 5 }],
  });
  assert.equal(pair.points.length, 1);

  const bus = buildBus(doc, {
    ownerId: n1.id,
    points: [
      { x: 10, y: 20 },
      { x: 10, y: 60 },
    ],
  });
  assert.equal(bus.points.length, 2);

  const contour = buildContour(doc, { points: SQUARE });
  assert.equal(contour.points.length, 4);

  assert.throws(() => buildBus(doc, { ownerId: n1.id, points: [{ x: 0, y: 0 }] }), /at least two/);
  assert.throws(
    () =>
      buildContour(doc, {
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      }),
    /at least three/,
  );
  assert.equal(doc.elements.size, 0);
});

test('all atomic commands execute, undo to exact snapshot, and redo cleanly', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', pos: { x: 100, y: 0 } });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c', pos: { x: 200, y: 0 } });
  const contour = createContour(doc, { points: SQUARE, systemIdtf: 'box' });
  const bus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 50 },
    ],
  });
  const pair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: a.id,
    endId: b.id,
    beginDot: 0.25,
    endDot: 0.75,
    points: [
      { x: 30, y: 10 },
      { x: 70, y: 20 },
    ],
  });

  const history = new CommandHistory(doc);
  const extraNode = buildNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'extra' });

  const checkCycle = (run: () => void, verifyAfter: () => void): void => {
    const before = snapshotDoc(doc);
    run();
    const after = snapshotDoc(doc);
    verifyAfter();
    assert.deepEqual(validateDocument(doc), []);
    assert.equal(history.undo(), true);
    assert.deepEqual(snapshotDoc(doc), before);
    assert.equal(history.redo(), true);
    assert.deepEqual(snapshotDoc(doc), after);
  };

  checkCycle(
    () => history.execute(new AddElementCommand(extraNode)),
    () => assert.equal(doc.elements.has(extraNode.id), true),
  );
  checkCycle(
    () => history.execute(new RemoveElementCommand(extraNode.id)),
    () => assert.equal(doc.elements.has(extraNode.id), false),
  );
  checkCycle(
    () => history.execute(new MoveElementCommand(a.id, 15, -5)),
    () => assert.deepEqual(a.pos, { x: 15, y: -5 }),
  );
  checkCycle(
    () => history.execute(new SetSystemIdtfCommand(a.id, 'alpha')),
    () => assert.equal(a.systemIdtf, 'alpha'),
  );
  checkCycle(
    () => history.execute(new SetMainIdtfCommand(a.id, 'lang_ru', 'Альфа')),
    () => assert.equal(a.mainIdtfs['lang_ru'], 'Альфа'),
  );
  checkCycle(
    () => history.execute(new SetNodeTypeCommand(a.id, ScType.VarNodeNonRole.value)),
    () => assert.equal(a.scType, ScType.VarNodeNonRole.value),
  );
  checkCycle(
    () => history.execute(new SetPairTypeCommand(pair.id, ScType.VarCommonArc.value)),
    () => assert.equal(pair.scType, ScType.VarCommonArc.value),
  );
  checkCycle(
    () =>
      history.execute(
        new SetContentCommand(a.id, {
          kind: 'string',
          mimeType: 'content/term',
          fileName: '',
          visible: true,
          data: 'hello',
        }),
      ),
    () => assert.equal(a.content.data, 'hello'),
  );
  checkCycle(
    () =>
      history.execute(
        new SetPointsCommand(bus.id, [
          { x: 15, y: -5 },
          { x: 15, y: 80 },
          { x: 40, y: 80 },
        ]),
      ),
    () => assert.equal(bus.points.length, 3),
  );
  checkCycle(
    () => history.execute(new SetParentCommand(b.id, contour.id)),
    () => assert.equal(b.parentId, contour.id),
  );
  checkCycle(
    () => history.execute(new ReconnectPairCommand(pair.id, { endId: c.id, endDot: 0.5 })),
    () => {
      assert.equal(pair.endId, c.id);
      assert.equal(pair.endDot, 0.5);
    },
  );
  checkCycle(
    () => history.execute(new ReversePairCommand(pair.id)),
    () => {
      assert.equal(pair.beginId, c.id);
      assert.equal(pair.endId, a.id);
      assert.equal(pair.beginDot, 0.5);
      assert.equal(pair.endDot, 0.25);
      assert.deepEqual(pair.points, [
        { x: 70, y: 20 },
        { x: 30, y: 10 },
      ]);
    },
  );
});

test('atomic commands validate inputs and forbid contour cycles', () => {
  const doc = createDocument();
  const n = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n' });
  const c1 = createContour(doc, { points: SQUARE });
  const c2 = createContour(doc, { points: SQUARE, parentId: c1.id });
  const bus = createBus(doc, {
    ownerId: n.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });

  assert.throws(() => new RemoveElementCommand('404').execute(doc), /does not exist/);
  assert.throws(() => new MoveElementCommand(n.id, Number.NaN, 0), /finite/);
  assert.throws(() => new SetNodeTypeCommand(c1.id, ScType.ConstNode.value).execute(doc), /not a node/);
  assert.throws(() => new SetPairTypeCommand(n.id, ScType.ConstCommonArc.value).execute(doc), /not a pair/);
  assert.throws(
    () =>
      new SetContentCommand(c1.id, { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' }).execute(doc),
    /not a node/,
  );
  assert.throws(() => new SetPointsCommand(n.id, [{ x: 0, y: 0 }]).execute(doc), /no points/);
  assert.throws(() => new SetPointsCommand(bus.id, [{ x: 0, y: 0 }]).execute(doc), /at least two/);
  assert.throws(
    () =>
      new SetPointsCommand(c1.id, [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ]).execute(doc),
    /at least three/,
  );
  assert.throws(() => new SetParentCommand(n.id, '404').execute(doc), /does not exist/);
  assert.throws(() => new SetParentCommand(n.id, bus.id).execute(doc), /not a contour/);
  assert.throws(() => new SetParentCommand(c1.id, c1.id).execute(doc), /cycle/);
  assert.throws(() => new SetParentCommand(c1.id, c2.id).execute(doc), /cycle/);

  const pair = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: n.id, endId: c1.id });
  assert.throws(() => new ReconnectPairCommand(pair.id, { beginId: '404' }).execute(doc), /does not exist/);
  assert.throws(() => new ReconnectPairCommand(pair.id, { endId: '404' }).execute(doc), /does not exist/);
  assert.throws(() => new ReversePairCommand(n.id).execute(doc), /not a pair/);
});

test('MoveElementCommand coalesces with matching mergeKey and stays separate without it', () => {
  const doc = createDocument();
  const n = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 } });
  const history = new CommandHistory(doc);

  history.execute(new MoveElementCommand(n.id, 1, 2, 'drag-1'));
  history.execute(new MoveElementCommand(n.id, 3, 4, 'drag-1'));
  history.execute(new MoveElementCommand(n.id, 5, 6, 'drag-1'));
  assert.deepEqual(n.pos, { x: 19, y: 32 });
  assert.equal(history.undoCount, 1);
  history.undo();
  assert.deepEqual(n.pos, { x: 10, y: 20 });

  history.execute(new MoveElementCommand(n.id, 1, 0));
  history.execute(new MoveElementCommand(n.id, 2, 0));
  history.execute(new MoveElementCommand(n.id, 3, 0));
  assert.equal(history.undoCount, 3);
  history.undo();
  assert.deepEqual(n.pos, { x: 13, y: 20 });
});

test('createDeleteCommand cascades across buses, pairs, and pairs-on-pairs and undoes cleanly', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
  const bus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const onBus = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: b.id });
  const meta = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: onBus.id, endId: c.id });
  const keep = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: b.id, endId: c.id });

  const before = snapshotDoc(doc);
  const history = new CommandHistory(doc);

  history.execute(createDeleteCommand(doc, [a.id]));
  assert.deepEqual([...doc.elements.keys()], [b.id, c.id, keep.id]);
  assert.equal(doc.elements.has(meta.id), false, 'a pair on a removed pair is removed too');
  assert.deepEqual(validateDocument(doc), []);

  assert.equal(history.undo(), true);
  assert.deepEqual(snapshotDoc(doc), before);
  assert.deepEqual(validateDocument(doc), []);
});

test('createDeleteCommand handles contour children in both reparent and recursive modes', () => {
  const doc = createDocument();
  const root = createContour(doc, { points: SQUARE, systemIdtf: 'root' });
  const nested = createContour(doc, { points: SQUARE, systemIdtf: 'nested', parentId: root.id });
  const child = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'child', parentId: nested.id });
  const topChild = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'topChild', parentId: root.id });

  const before = snapshotDoc(doc);
  const history = new CommandHistory(doc);

  // Deleting both contours without deleteContourChildren reparents surviving children to NO_PARENT.
  history.execute(createDeleteCommand(doc, [root.id, nested.id], { deleteContourChildren: false }));
  assert.equal(doc.elements.has(root.id), false);
  assert.equal(doc.elements.has(nested.id), false);
  assert.equal(child.parentId, NO_PARENT);
  assert.equal(topChild.parentId, NO_PARENT);
  assert.deepEqual(validateDocument(doc), []);

  history.undo();
  assert.deepEqual(snapshotDoc(doc), before);

  // Deleting outer contour with deleteContourChildren: true removes nested contour and both children.
  history.execute(createDeleteCommand(doc, [root.id], { deleteContourChildren: true }));
  assert.equal(doc.elements.size, 0);

  history.undo();
  assert.deepEqual(snapshotDoc(doc), before);
});

test('MoveVertexCommand moves a single bend vertex with coalescing and undoes cleanly', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
  const pair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: b.id,
    points: [
      { x: 50, y: 40 },
      { x: 150, y: 40 },
    ],
  });

  const history = new CommandHistory(doc);
  history.execute(new MoveVertexCommand(pair.id, 0, 10, 20, 'v-drag'));
  history.execute(new MoveVertexCommand(pair.id, 0, 5, -10, 'v-drag'));

  assert.deepEqual(pair.points[0], { x: 65, y: 50 });
  assert.deepEqual(pair.points[1], { x: 150, y: 40 });
  assert.equal(history.undoCount, 1);

  history.undo();
  assert.deepEqual(pair.points[0], { x: 50, y: 40 });
});

test('SetSystemIdtfCommand, SetMainIdtfCommand, and SetContentCommand coalesce typed edits with a mergeKey', () => {
  const doc = createDocument();
  const n = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'Sun',
    mainIdtfs: { lang_ru: 'Солн' },
  });
  const history = new CommandHistory(doc);

  // Typing "Sunset" character by character inside one focus session.
  for (const value of ['Sune', 'Sunse', 'Sunset']) history.execute(new SetSystemIdtfCommand(n.id, value, 'idtf-1'));
  assert.equal(n.systemIdtf, 'Sunset');
  assert.equal(history.undoCount, 1);
  history.undo();
  assert.equal(n.systemIdtf, 'Sun');

  // Typing multilingual main_idtf coalesces independently by language and mergeKey.
  history.execute(new SetMainIdtfCommand(n.id, 'lang_ru', 'Солнц', 'ru-1'));
  history.execute(new SetMainIdtfCommand(n.id, 'lang_ru', 'Солнце', 'ru-1'));
  assert.equal(n.mainIdtfs['lang_ru'], 'Солнце');
  assert.equal(history.undoCount, 1);
  history.undo();
  assert.equal(n.mainIdtfs['lang_ru'], 'Солн');

  // A new focus session is a separate undo step even for the same element.
  history.execute(new SetSystemIdtfCommand(n.id, 'Star', 'idtf-2'));
  assert.equal(history.undoCount, 1);

  // Without a mergeKey every edit stays separate.
  history.execute(new SetSystemIdtfCommand(n.id, 'a'));
  history.execute(new SetSystemIdtfCommand(n.id, 'ab'));
  assert.equal(history.undoCount, 3);

  const content = (data: string): SetContentCommand =>
    new SetContentCommand(
      n.id,
      { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data },
      'content-1',
    );
  history.execute(content('h'));
  history.execute(content('he'));
  history.execute(content('hel'));
  assert.equal(n.content.data, 'hel');
  assert.equal(history.undoCount, 4);
  history.undo();
  assert.equal(n.content.kind, 'empty');
});

test('SetNodeTypeCommand clears inferredScType and SetPairTypeCommand clears legacy GWF metadata with clean undo/redo', () => {
  const doc = createDocument();
  const n1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    inferredScType: ScType.ConstNodeNonRole.value,
    systemIdtf: 'nrel_custom',
  });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'target' });
  const pair = createPair(doc, {
    scType: ScType.ConstFuzArc.value,
    beginId: n1.id,
    endId: n2.id,
    extra: { [GWF_LEGACY_TYPE_KEY]: 'arc/const/fuz/temp' },
  });

  const history = new CommandHistory(doc);

  history.execute(new SetNodeTypeCommand(n1.id, ScType.ConstNodeNonRole.value));
  assert.equal(n1.scType, ScType.ConstNodeNonRole.value);
  assert.equal(n1.inferredScType, undefined);

  history.undo();
  assert.equal(n1.scType, ScType.ConstNode.value);
  assert.equal(n1.inferredScType, ScType.ConstNodeNonRole.value);

  history.redo();
  assert.equal(n1.scType, ScType.ConstNodeNonRole.value);
  assert.equal(n1.inferredScType, undefined);

  history.execute(new SetPairTypeCommand(pair.id, ScType.ConstPermPosArc.value));
  assert.equal(pair.scType, ScType.ConstPermPosArc.value);
  assert.equal(pair.extra, undefined);

  history.undo();
  assert.equal(pair.scType, ScType.ConstFuzArc.value);
  assert.equal(pair.extra?.[GWF_LEGACY_TYPE_KEY], 'arc/const/fuz/temp');

  history.redo();
  assert.equal(pair.scType, ScType.ConstPermPosArc.value);
  assert.equal(pair.extra, undefined);
});
