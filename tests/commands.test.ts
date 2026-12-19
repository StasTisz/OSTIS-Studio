import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AddElementCommand,
  ApplyLayoutCommand,
  MoveElementCommand,
  MoveElementsCommand,
  MoveVertexCommand,
  RebindVisualAliasCommand,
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
  captureLayoutState,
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
    elements: [...doc.elements.entries()].map(([id, el]) => [id, cloneElement(el)]),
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

test('C2: createDeleteCommand promotes first surviving visualAliasOfId clone with metadata and rebinds others reversibly', () => {
  const doc = createDocument();
  const c1 = createContour(doc, { points: SQUARE, systemIdtf: 'c1' });
  const c2 = createContour(doc, { points: SQUARE, systemIdtf: 'c2' });
  const c3 = createContour(doc, { points: SQUARE, systemIdtf: 'c3' });

  const canon = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_star',
    mainIdtfs: { lang_ru: 'Звезда', lang_en: 'Star' },
    parentId: c1.id,
    pos: { x: 10, y: 10 },
  });
  canon.scAddr = 5001;

  const clone1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: canon.id,
    mainIdtfs: { lang_ru: 'Своё имя' }, // Keeps own lang_ru, inherits lang_en, systemIdtf, scAddr
    parentId: c2.id,
    pos: { x: 20, y: 20 },
  });
  const clone2 = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: canon.id,
    parentId: c3.id,
    pos: { x: 30, y: 30 },
  });
  const other = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'other', parentId: c2.id });
  const pairOnClone1 = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: clone1.id,
    endId: other.id,
    parentId: c2.id,
  });
  const pairOnClone2 = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: clone2.id,
    endId: other.id,
    parentId: c3.id,
  });

  const before = snapshotDoc(doc);
  const history = new CommandHistory(doc);

  // Deleting contour c1 (with deleteContourChildren: true) deletes canon, NOT clone1/clone2 or their pairs!
  history.execute(createDeleteCommand(doc, [c1.id], { deleteContourChildren: true }));
  assert.equal(doc.elements.has(canon.id), false);
  assert.equal(doc.elements.has(clone1.id), true);
  assert.equal(doc.elements.has(clone2.id), true);
  assert.equal(doc.elements.has(pairOnClone1.id), true);
  assert.equal(doc.elements.has(pairOnClone2.id), true);
  assert.equal(clone1.visualAliasOfId, undefined, 'first surviving clone promoted to canonical');
  assert.equal(clone1.scAddr, 5001, 'scAddr transferred to promoted clone');
  assert.equal(clone1.systemIdtf, 'concept_star', 'missing systemIdtf transferred');
  assert.deepEqual(clone1.mainIdtfs, { lang_ru: 'Своё имя', lang_en: 'Star' });
  assert.equal(clone2.visualAliasOfId, clone1.id, 'remaining clone rebound to promoted node');
  assert.equal(clone2.scAddr, undefined);
  assert.deepEqual(validateDocument(doc), []);

  const after = snapshotDoc(doc);
  assert.equal(history.undo(), true);
  assert.deepEqual(snapshotDoc(doc), before);
  assert.deepEqual(validateDocument(doc), []);

  assert.equal(history.redo(), true);
  assert.deepEqual(snapshotDoc(doc), after);
  assert.deepEqual(validateDocument(doc), []);

  // Chained alias: deleting middle clone rebinds leaf clone to surviving canonical ancestor.
  const chainDoc = createDocument();
  const root = createNode(chainDoc, { scType: ScType.ConstNode.value, systemIdtf: 'root' });
  const mid = createNode(chainDoc, { scType: ScType.ConstNode.value, visualAliasOfId: root.id });
  const leaf = createNode(chainDoc, { scType: ScType.ConstNode.value, visualAliasOfId: mid.id });
  const chainBefore = snapshotDoc(chainDoc);
  const chainHist = new CommandHistory(chainDoc);
  chainHist.execute(createDeleteCommand(chainDoc, [mid.id]));
  assert.equal(leaf.visualAliasOfId, root.id);
  assert.deepEqual(validateDocument(chainDoc), []);
  chainHist.undo();
  assert.deepEqual(snapshotDoc(chainDoc), chainBefore);

  // Interwoven 4-cycle `a -> b -> c -> d -> a` with [b, d] deleted must break cleanly without creating `a <-> c`.
  {
    const cycDoc = createDocument();
    const a = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
    const b = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
    const c = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
    const d = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'd' });
    a.visualAliasOfId = b.id;
    b.visualAliasOfId = c.id;
    c.visualAliasOfId = d.id;
    d.visualAliasOfId = a.id;
    const cycBefore = snapshotDoc(cycDoc);
    const cycHist = new CommandHistory(cycDoc);
    cycHist.execute(createDeleteCommand(cycDoc, [b.id, d.id]));
    assert.equal(a.visualAliasOfId, undefined);
    assert.equal(c.visualAliasOfId, a.id);
    assert.deepEqual(validateDocument(cycDoc), []);
    cycHist.undo();
    assert.deepEqual(snapshotDoc(cycDoc), cycBefore);
  }

  // Deleted alias cycle `b -> c -> d -> b` with surviving aliases `a -> b` and `e -> c` must promote only one node
  // (preventing duplicate scAddr transfer).
  {
    const delCycDoc = createDocument();
    const b = createNode(delCycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
    const c = createNode(delCycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
    const d = createNode(delCycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'd' });
    b.scAddr = 42;
    b.visualAliasOfId = c.id;
    c.visualAliasOfId = d.id;
    d.visualAliasOfId = b.id;
    const a = createNode(delCycDoc, { scType: ScType.ConstNode.value, visualAliasOfId: b.id });
    const e = createNode(delCycDoc, { scType: ScType.ConstNode.value, visualAliasOfId: c.id });
    const delCycBefore = snapshotDoc(delCycDoc);
    const delCycHist = new CommandHistory(delCycDoc);
    delCycHist.execute(createDeleteCommand(delCycDoc, [b.id, c.id, d.id]));
    assert.equal(a.visualAliasOfId, undefined);
    assert.equal(a.scAddr, 42);
    assert.equal(e.visualAliasOfId, a.id);
    assert.equal(e.scAddr, undefined);
    assert.deepEqual(validateDocument(delCycDoc), []);
    delCycHist.undo();
    assert.deepEqual(snapshotDoc(delCycDoc), delCycBefore);
  }

  // Direct RebindVisualAliasCommand validation: rejects missing target, non-node target, self-loop, and multi-hop cycle.
  {
    const rbDoc = createDocument();
    const n1 = createNode(rbDoc, { scType: ScType.ConstNode.value });
    const n2 = createNode(rbDoc, { scType: ScType.ConstNode.value, visualAliasOfId: n1.id });
    const n3 = createNode(rbDoc, { scType: ScType.ConstNode.value, visualAliasOfId: n2.id });
    const cnt = createContour(rbDoc, { points: SQUARE });
    assert.throws(() => new RebindVisualAliasCommand(n1.id, '404').execute(rbDoc), /does not exist/);
    assert.throws(() => new RebindVisualAliasCommand(n1.id, cnt.id).execute(rbDoc), /not a node/);
    assert.throws(() => new RebindVisualAliasCommand(n1.id, n1.id).execute(rbDoc), /to itself/);
    assert.throws(() => new RebindVisualAliasCommand(n1.id, n2.id).execute(rbDoc), /alias cycle/);
    assert.throws(() => new RebindVisualAliasCommand(n1.id, n3.id).execute(rbDoc), /alias cycle/);
    assert.deepEqual(validateDocument(rbDoc), []);
  }
});

test('M1 & m7: SetContentCommand.mergeWith keeps execute === redo for all 5 incompatible subtypes and clears inferredScType', () => {
  const incompatibleSubtypes = [
    ScType.ConstNodeNonRole.value,
    ScType.ConstNodeTuple.value,
    ScType.ConstNodeStructure.value,
    ScType.ConstNodeRole.value,
    ScType.ConstNodeSuperclass.value,
  ];

  for (const subtype of incompatibleSubtypes) {
    const doc = createDocument();
    const n = createNode(doc, {
      scType: subtype,
      inferredScType: ScType.ConstNodeClass.value,
    });
    const before = snapshotDoc(doc);
    const history = new CommandHistory(doc);

    history.execute(
      new SetContentCommand(
        n.id,
        { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'txt' },
        'edit-content',
      ),
    );
    assert.equal(n.scType, ScType.ConstNodeLink.value);
    assert.equal(n.inferredScType, undefined, 'm7: turning node into sc-link clears stale inferredScType');

    history.execute(
      new SetContentCommand(
        n.id,
        { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' },
        'edit-content',
      ),
    );
    assert.equal(history.undoCount, 1);
    assert.equal(n.scType, ScType.ConstNode.value);
    assert.equal(n.inferredScType, undefined);

    const after = snapshotDoc(doc);
    history.undo();
    assert.deepEqual(snapshotDoc(doc), before);
    history.redo();
    assert.deepEqual(snapshotDoc(doc), after, `redo must match execute for subtype 0x${subtype.toString(16)}`);
  }
});

test('M3: ReconnectPairCommand forbids self-loops, pair-on-pair cycles, and invalid beginDot/endDot', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value });
  const b = createNode(doc, { scType: ScType.ConstNode.value });
  const p1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });
  const p2 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p1.id, endId: b.id });
  const p3 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p2.id, endId: a.id });

  assert.throws(() => new ReconnectPairCommand(p1.id, { beginDot: Number.NaN }), /beginDot/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { endDot: Number.POSITIVE_INFINITY }), /endDot/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { beginDot: -0.25 }), /beginDot/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { beginId: p1.id }).execute(doc), /self-loop/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { endId: p1.id }).execute(doc), /self-loop/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { endId: p2.id }).execute(doc), /cycle/i);
  assert.throws(() => new ReconnectPairCommand(p1.id, { beginId: p3.id }).execute(doc), /cycle/i);
  assert.deepEqual(validateDocument(doc), []);
});

test('M4, M12, M2 & MoveElementsCommand: bit-exact undo/redo with zero float drift and overflow protection', () => {
  const doc = createDocument();
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0.1, y: 0.2 } });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0.1, y: 0.3 } });
  const pair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: n1.id,
    endId: n2.id,
    points: [{ x: 0.1, y: 0.2 }],
  });
  const history = new CommandHistory(doc);

  // Float drift check on coalesced MoveElementCommand: 0.1 + 0.2 + 0.3 vs 0.1 + (0.2 + 0.3).
  const beforeMove1 = snapshotDoc(doc);
  history.execute(new MoveElementCommand(n1.id, 0.2, 0.1, 'f1'));
  history.execute(new MoveElementCommand(n1.id, 0.3, 0.2, 'f1'));
  assert.equal(history.undoCount, 1);
  const afterMove1 = snapshotDoc(doc);
  history.undo();
  assert.deepEqual(snapshotDoc(doc), beforeMove1, 'MoveElementCommand undo must have zero float drift');
  history.redo();
  assert.deepEqual(snapshotDoc(doc), afterMove1, 'MoveElementCommand redo must be bit-exact');

  // MoveElementsCommand: deduplicates ids, coalesces, bit-exact undo/redo.
  const beforeMulti = snapshotDoc(doc);
  history.execute(new MoveElementsCommand([n1.id, n2.id, n1.id], 0.2, -0.1, 'm1'));
  history.execute(new MoveElementsCommand([n1.id, n2.id], 0.1, -0.2, 'm1'));
  assert.equal(history.undoCount, 2);
  const afterMulti = snapshotDoc(doc);
  history.undo();
  assert.deepEqual(snapshotDoc(doc), beforeMulti);
  history.redo();
  assert.deepEqual(snapshotDoc(doc), afterMulti);

  // MoveVertexCommand: bit-exact undo/redo.
  const beforeV = snapshotDoc(doc);
  history.execute(new MoveVertexCommand(pair.id, 0, 0.2, 0.1, 'v1'));
  history.execute(new MoveVertexCommand(pair.id, 0, 0.3, 0.2, 'v1'));
  const afterV = snapshotDoc(doc);
  history.undo();
  assert.deepEqual(snapshotDoc(doc), beforeV);
  history.redo();
  assert.deepEqual(snapshotDoc(doc), afterV);

  // M12: overflow to Infinity throws before mutating any element.
  const big = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 0 } });
  const normal = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 5, y: 5 } });
  assert.throws(() => new MoveElementCommand(big.id, 1e308, 0).execute(doc), /finite/i);
  assert.equal(big.pos.x, 1e308);
  assert.throws(() => new MoveElementsCommand([normal.id, big.id], 1e308, 0).execute(doc), /finite/i);
  assert.equal(normal.pos.x, 5, 'MoveElementsCommand must stay atomic on overflow');
  const bigPair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: big.id,
    endId: normal.id,
    points: [{ x: 1e308, y: 0 }],
  });
  assert.throws(() => new MoveVertexCommand(bigPair.id, 0, 1e308, 0).execute(doc), /finite/i);
  assert.equal(bigPair.points[0]?.x, 1e308);

  // M2: Move*.mergeWith returns null (does not throw) when summed delta overflows Infinity.
  const neg = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: -1e308, y: 0 } });
  const h2 = new CommandHistory(doc);
  h2.execute(new MoveElementCommand(neg.id, 1e308, 0, 'overflow-merge'));
  h2.execute(new MoveElementCommand(neg.id, 1e308, 0, 'overflow-merge'));
  assert.equal(h2.undoCount, 2, 'overflowing merge must fall back to separate history steps');
  assert.equal(neg.pos.x, 1e308);
  h2.undo();
  h2.undo();
  assert.equal(neg.pos.x, -1e308);
});

test('M5, M6, m8 & deep cascade: exact Map order on undo, cyclic/broken contour deletion, empty ids, and depth-4 pairs with scAddr', () => {
  // M5: RemoveElementCommand.undo restores exact Map insertion order (even for first/middle element).
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });
  a.scAddr = 10;
  const p1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: b.id });
  p1.scAddr = 11;
  const p2 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p1.id, endId: c.id });
  p2.scAddr = 12;
  const p3 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p2.id, endId: b.id });
  p3.scAddr = 13;
  const p4 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p3.id, endId: c.id });
  p4.scAddr = 14;

  const before = snapshotDoc(doc);
  const history = new CommandHistory(doc);
  history.execute(createDeleteCommand(doc, [a.id]));
  assert.deepEqual([...doc.elements.keys()], [b.id, c.id]);
  history.undo();
  assert.deepEqual([...doc.elements.keys()], [a.id, b.id, c.id, p1.id, p2.id, p3.id, p4.id]);
  assert.deepEqual(snapshotDoc(doc), before);

  // m8: empty ids array rejected.
  assert.throws(() => createDeleteCommand(doc, []), /at least one/);

  // M6: deleting contour inside 2-cycle, 3-cycle, or with broken parent reparents cleanly to NO_PARENT.
  for (const cycleLen of [2, 3] as const) {
    const cDoc = createDocument();
    const contours = Array.from({ length: cycleLen }, () => createContour(cDoc, { points: SQUARE }));
    for (let i = 0; i < cycleLen; i++) {
      contours[i]!.parentId = contours[(i + 1) % cycleLen]!.id;
    }
    const cHist = new CommandHistory(cDoc);
    cHist.execute(createDeleteCommand(cDoc, [contours[0]!.id], { deleteContourChildren: false }));
    assert.equal(cDoc.elements.has(contours[0]!.id), false);
    assert.deepEqual(validateDocument(cDoc), []);
    cHist.undo();
    assert.equal(cDoc.elements.has(contours[0]!.id), true);
  }

  // M6: broken non-contour / missing parent on deleted contour.
  const bDoc = createDocument();
  const cBroken = createContour(bDoc, { points: SQUARE, parentId: '999' });
  const child = createNode(bDoc, { scType: ScType.ConstNode.value, parentId: cBroken.id });
  createDeleteCommand(bDoc, [cBroken.id]).execute(bDoc);
  assert.equal(child.parentId, NO_PARENT);
  assert.deepEqual(validateDocument(bDoc), []);
});

test('M7, M8, M9, M10, SetPointsCommand.mergeWith, ApplyLayoutCommand, and getAffected/StructuralElementIds', () => {
  const doc = createDocument();
  const n = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 } });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 50, y: 60 } });
  const bus = createBus(doc, {
    ownerId: n.id,
    points: [
      { x: 10, y: 20 },
      { x: 10, y: 80 },
    ],
  });
  const contour = createContour(doc, { points: SQUARE });
  const pair = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: n.id,
    endId: n2.id,
    points: [{ x: 30, y: 40 }],
  });

  // M7: SetMainIdtfCommand rejects `__proto__`.
  assert.throws(() => new SetMainIdtfCommand(n.id, '__proto__', 'bad'), /Invalid language system identifier/);

  // M8: SetPointsCommand rejects non-finite points in constructor.
  assert.throws(() => new SetPointsCommand(pair.id, [{ x: Number.NaN, y: 0 }]), /finite/);

  // SetPointsCommand.mergeWith coalesces edits and undoes to pre-chain state.
  const history = new CommandHistory(doc);
  const beforePts = snapshotDoc(doc);
  history.execute(new SetPointsCommand(pair.id, [{ x: 31, y: 41 }], 'pts'));
  history.execute(
    new SetPointsCommand(
      pair.id,
      [
        { x: 35, y: 45 },
        { x: 40, y: 50 },
      ],
      'pts',
    ),
  );
  assert.equal(history.undoCount, 1);
  assert.deepEqual(pair.points, [
    { x: 35, y: 45 },
    { x: 40, y: 50 },
  ]);
  history.undo();
  assert.deepEqual(snapshotDoc(doc), beforePts);

  // M8 & M10: ApplyLayoutCommand validates finite coords / min points and deep-clones after & before.
  const badBusState = {
    nodePositions: new Map(),
    pairShapes: new Map(),
    busPoints: new Map([[bus.id, [{ x: 0, y: 0 }]]]),
    contourPoints: new Map(),
  };
  assert.throws(() => new ApplyLayoutCommand(badBusState), /at least two points/);

  const badContourState = {
    nodePositions: new Map(),
    pairShapes: new Map(),
    busPoints: new Map(),
    contourPoints: new Map([
      [
        contour.id,
        [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      ],
    ]),
  };
  assert.throws(() => new ApplyLayoutCommand(badContourState), /at least three points/);

  const badNodeState = {
    nodePositions: new Map([[n.id, { x: Number.POSITIVE_INFINITY, y: 0 }]]),
    pairShapes: new Map(),
    busPoints: new Map(),
    contourPoints: new Map(),
  };
  assert.throws(() => new ApplyLayoutCommand(badNodeState), /finite/);

  const badPairDotState = {
    nodePositions: new Map(),
    pairShapes: new Map([[pair.id, { points: [], beginDot: -0.1, endDot: 0 }]]),
    busPoints: new Map(),
    contourPoints: new Map(),
  };
  assert.throws(() => new ApplyLayoutCommand(badPairDotState), /beginDot/i);

  const badPairPointState = {
    nodePositions: new Map(),
    pairShapes: new Map([[pair.id, { points: [{ x: Number.NaN, y: 0 }], beginDot: 0, endDot: 0 }]]),
    busPoints: new Map(),
    contourPoints: new Map(),
  };
  assert.throws(() => new ApplyLayoutCommand(badPairPointState), /finite/);
  assert.throws(() => new ApplyLayoutCommand(captureLayoutState(doc), badNodeState), /finite/);

  const beforeLayout = captureLayoutState(doc);
  const afterLayout = captureLayoutState(doc);
  afterLayout.nodePositions.get(n.id)!.x = 100;
  const applyCmd = new ApplyLayoutCommand(afterLayout, beforeLayout);
  // M9: undo before execute must throw even when `before` was passed explicitly!
  assert.throws(() => applyCmd.undo(doc), /cannot undo before execute/);

  // Mutate caller's afterLayout & beforeLayout after construction — must not corrupt command snapshots!
  afterLayout.nodePositions.get(n.id)!.x = 9999;
  beforeLayout.nodePositions.get(n.id)!.x = -9999;

  history.execute(applyCmd);
  assert.equal(n.pos.x, 100);
  history.undo();
  assert.equal(n.pos.x, 10);
  history.redo();
  assert.equal(n.pos.x, 100);

  // M9: every command rejects undo() before execute().
  const unexecutedCommands = [
    new AddElementCommand(buildNode(doc, { scType: ScType.ConstNode.value }, '999')),
    new RemoveElementCommand(n.id),
    new MoveElementCommand(n.id, 1, 1),
    new MoveElementsCommand([n.id], 1, 1),
    new MoveVertexCommand(pair.id, 0, 1, 1),
    new SetPointsCommand(pair.id, [{ x: 1, y: 1 }]),
    new SetParentCommand(n.id, contour.id),
    new SetSystemIdtfCommand(n.id, 'sys'),
    new SetMainIdtfCommand(n.id, 'lang_ru', 'Ру'),
    new SetNodeTypeCommand(n.id, ScType.VarNode.value),
    new SetPairTypeCommand(pair.id, ScType.VarCommonArc.value),
    new SetContentCommand(n.id, { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' }),
    new ReconnectPairCommand(pair.id, { endDot: 0.5 }),
    new ReversePairCommand(pair.id),
    new RebindVisualAliasCommand(n.id, n2.id),
    new ApplyLayoutCommand(captureLayoutState(doc)),
  ];
  for (const cmd of unexecutedCommands) {
    assert.throws(() => cmd.undo(doc), /cannot undo before execute/, `${cmd.label} must reject undo before execute`);
  }

  // getAffectedElementIds & getStructuralElementIds coverage.
  const rebindCmd = new RebindVisualAliasCommand(n.id, n2.id);
  rebindCmd.execute(doc);
  assert.deepEqual([...rebindCmd.getAffectedElementIds()].sort(), [n.id, n2.id].sort());
  rebindCmd.undo(doc);
  const addNew = new AddElementCommand(buildPair(doc, { beginId: n.id, endId: n2.id, parentId: contour.id }, '500'));
  assert.deepEqual([...addNew.getAffectedElementIds()].sort(), [contour.id, n.id, n2.id, '500'].sort());
  assert.deepEqual([...addNew.getStructuralElementIds()], ['500']);

  const remPair = new RemoveElementCommand(pair.id);
  assert.deepEqual([...remPair.getStructuralElementIds()], [pair.id]);
  remPair.execute(doc);
  assert.deepEqual([...remPair.getAffectedElementIds()].sort(), [n.id, n2.id, pair.id].sort());
  remPair.undo(doc);

  const moveMulti = new MoveElementsCommand([n.id, n2.id], 1, 1);
  assert.deepEqual([...moveMulti.getAffectedElementIds()], [n.id, n2.id]);
  assert.ok([...applyCmd.getAffectedElementIds()].includes(n.id));
  assert.ok([...applyCmd.getAffectedElementIds()].includes(pair.id));
  assert.ok([...applyCmd.getAffectedElementIds()].includes(bus.id));
  assert.ok([...applyCmd.getAffectedElementIds()].includes(contour.id));
});
