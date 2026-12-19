import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { resolveDocumentForScs } from '../src/serialization/scs/resolve.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const SQUARE = [
  { x: -10, y: -10 },
  { x: 110, y: -10 },
  { x: 110, y: 90 },
  { x: -10, y: 90 },
];

const ARC = ScType.ConstPermPosArc.value;
const EDGE = ScType.ConstCommonArc.value;

test('a pair endpoint on a bus resolves to the owner node', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const bus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const pair = createPair(doc, { scType: ARC, beginId: bus.id, endId: b.id });

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);
  const record = resolved.pairs.get(pair.id);
  assert.ok(record);
  assert.equal(record.beginTargetId, a.id, 'the bus disappears, the edge starts at its owner');
  assert.equal(record.endTargetId, b.id);
  assert.equal(record.connector, '->');
  assert.equal(record.alias, undefined, 'not referenced by another pair and no idtf');
  assert.deepEqual([...resolved.scopes.keys()], [NO_PARENT]);
  assert.deepEqual(resolved.scopes.get(NO_PARENT)?.pairsAfterContours, [pair.id]);
});

test('a bus with a broken owner produces a warning and kills the pairs on it', () => {
  const doc = createDocument();
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const bus = createBus(doc, {
    ownerId: '999',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const pair = createPair(doc, { scType: ARC, beginId: bus.id, endId: b.id });

  const resolved = resolveDocumentForScs(doc);
  assert.match(resolved.warnings.join('\n'), new RegExp(`Bus "${bus.id}": owner "999"`));
  assert.match(
    resolved.warnings.join('\n'),
    new RegExp(`Pair "${pair.id}": unresolved begin/end "${bus.id}", skipped`),
  );
  assert.equal(resolved.pairs.size, 0);
});

test('naming: cyrillic gets a generated id, deprecated reserved and constancy-conflicting names warn, active reserved keynodes stay intact', () => {
  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, mainIdtfs: { lang_ru: 'Марс' } }); // 1
  createNode(doc, { scType: ScType.ConstNode.value }); // 2
  const varPrefixed = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: '_x' }); // 3
  const activeReserved = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'sc_node' }); // 4
  const deprecatedReserved = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'sc_node_norole_relation',
  }); // 5
  const taken = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: '..node_1' }); // 6
  const afterTaken = createNode(doc, { scType: ScType.ConstNode.value }); // 7
  const validVar = createNode(doc, { scType: ScType.VarNode.value, systemIdtf: '_v1' }); // 8

  const resolved = resolveDocumentForScs(doc);
  // All valid user idtfs are reserved upfront, so the allocator skips '..node_1' even for
  // the first node — the plan reserves the whole set before allocating anything.
  assert.deepEqual(
    [...resolved.nodes.values()].map((node) => [node.scsId, node.mainIdtfs, node.constancy]),
    [
      ['..node_2', [{ text: 'Марс', lang: 'lang_ru' }], 'const'],
      ['..node_3', [], 'const'],
      ['..node_4', [{ text: '_x' }], 'const'],
      ['sc_node', [], 'const'],
      ['..node_5', [{ text: 'sc_node_norole_relation' }], 'const'],
      ['..node_1', [], 'const'],
      ['..node_6', [], 'const'],
      ['_v1', [], 'var'],
    ],
    'active reserved keynodes stay intact while deprecated reserved keynodes warn and fall back',
  );

  const joined = resolved.warnings.join('\n');
  assert.doesNotMatch(joined, /Марс/, 'a cyrillic mainIdtf is not a warning, it goes to nrel_main_idtf');
  assert.doesNotMatch(joined, new RegExp(`Node "${activeReserved.id}"`), 'active sc_node does not warn');
  assert.match(joined, new RegExp(`Node "${varPrefixed.id}": idtf "_x" .*contradicts the node constancy`));
  assert.match(
    joined,
    new RegExp(`Node "${deprecatedReserved.id}": idtf "sc_node_norole_relation" is a reserved keynode`),
  );
  assert.equal(resolved.nodes.get(taken.id)?.scsId, '..node_1');
  assert.equal(resolved.nodes.get(afterTaken.id)?.scsId, '..node_6');
  assert.deepEqual(resolved.nodes.get(validVar.id)?.mainIdtfs, []);
});

test('pairs on pairs, added in reverse order, are topologically sorted', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  // Document order: third, second, first — each references its predecessor by id.
  const third = createPair(doc, { scType: EDGE, beginId: 'pending-2', endId: b.id });
  const second = createPair(doc, { scType: EDGE, beginId: 'pending-1', endId: b.id });
  const first = createPair(doc, { scType: EDGE, beginId: a.id, endId: b.id });
  third.beginId = second.id;
  second.beginId = first.id;

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);
  const plan = resolved.scopes.get(NO_PARENT);
  assert.ok(plan);
  assert.deepEqual(plan.pairsAfterContours, [first.id, second.id, third.id], 'global topological order');
  assert.deepEqual(plan.pairsBeforeContours, []);
  assert.equal(
    resolved.pairs.get(first.id)?.alias,
    '@pair_2',
    'alias numbers go in document order: third, second, first',
  );
  assert.equal(resolved.pairs.get(second.id)?.alias, '@pair_1');
  assert.equal(resolved.pairs.get(third.id)?.alias, undefined, 'referenced by nobody');
});

test('a pair cycle does not hang and both pairs are skipped with warnings', () => {
  const doc = createDocument();
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const first = createPair(doc, { scType: EDGE, beginId: 'pending-2', endId: b.id });
  const second = createPair(doc, { scType: EDGE, beginId: 'pending-1', endId: b.id });
  first.beginId = second.id;
  second.beginId = first.id;

  const resolved = resolveDocumentForScs(doc);
  assert.equal(resolved.pairs.size, 0);
  const cyclic = resolved.warnings.filter((warning) => /cyclic pair reference, skipped/.test(warning));
  assert.equal(cyclic.length, 2);
  assert.match(cyclic[0] ?? '', new RegExp(`Pair "${first.id}"`));
  assert.match(cyclic[1] ?? '', new RegExp(`Pair "${second.id}"`));
});

test('a pair referencing a skipped pair is dropped too', () => {
  const doc = createDocument();
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const bus = createBus(doc, {
    ownerId: '404',
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ],
  });
  const broken = createPair(doc, { scType: ARC, beginId: bus.id, endId: b.id });
  const dependent = createPair(doc, { scType: EDGE, beginId: broken.id, endId: b.id });

  const resolved = resolveDocumentForScs(doc);
  assert.equal(resolved.pairs.size, 0);
  assert.match(resolved.warnings.join('\n'), new RegExp(`Pair "${dependent.id}": references skipped pair`));
});

test('a dangling parent reference moves the element to the top level with a warning', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n', parentId: '999' });

  const resolved = resolveDocumentForScs(doc);
  assert.equal(resolved.nodes.get(node.id)?.scopeId, NO_PARENT);
  assert.match(
    resolved.warnings.join('\n'),
    new RegExp(`Element "${node.id}": missing parent contour "999", moved to top level`),
  );
});

test('a contour cycle is broken and its contours move to the top level', () => {
  const doc = createDocument();
  const first = createContour(doc, { points: SQUARE });
  const second = createContour(doc, { points: SQUARE });
  first.parentId = second.id;
  second.parentId = first.id;
  const inside = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n', parentId: first.id });

  const resolved = resolveDocumentForScs(doc);
  const joined = resolved.warnings.join('\n');
  assert.match(joined, new RegExp(`Contour "${first.id}": parent cycle broken, moved to top level`));
  assert.match(joined, new RegExp(`Contour "${second.id}": parent cycle broken, moved to top level`));
  assert.equal(resolved.contours.get(first.id)?.scopeId, NO_PARENT);
  assert.equal(resolved.contours.get(second.id)?.scopeId, NO_PARENT);
  assert.equal(
    resolved.nodes.get(inside.id)?.scopeId,
    first.id,
    'children stay in the contour, only its own parent link was broken',
  );
  assert.deepEqual([...resolved.scopes.keys()].sort(), [NO_PARENT, first.id, second.id].sort());
});

test('a pair of an outer scope used inside a child contour is emitted before the contours', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const contour = createContour(doc, { points: SQUARE });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', parentId: contour.id });
  const outer = createPair(doc, { scType: EDGE, beginId: a.id, endId: b.id, systemIdtf: 'link' });
  const inner = createPair(doc, { scType: EDGE, beginId: outer.id, endId: b.id, parentId: contour.id });

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.pairs.get(outer.id)?.alias, '@pair_1', 'referenced from inside the contour');
  assert.deepEqual(resolved.pairs.get(outer.id)?.mainIdtfs, [{ text: 'link' }]);

  const top = resolved.scopes.get(NO_PARENT);
  assert.ok(top);
  assert.deepEqual(top.pairsBeforeContours, [outer.id], 'the outer pair is declared before the contour block');
  assert.deepEqual(top.pairsAfterContours, []);
  assert.deepEqual(top.nodeIds, [a.id]);

  const inside = resolved.scopes.get(contour.id);
  assert.ok(inside);
  assert.deepEqual(inside.nodeIds, [b.id]);
  assert.deepEqual(inside.pairsAfterContours, [inner.id]);
  assert.equal(resolved.pairs.get(inner.id)?.scopeId, contour.id);
});

test('contours get allocated or user names; a scope exists for every contour', () => {
  const doc = createDocument();
  const named = createContour(doc, { points: SQUARE, systemIdtf: 'box' });
  const cyrillic = createContour(doc, { points: SQUARE, mainIdtfs: { lang_ru: 'Коробка' } });
  const reserved = createContour(doc, { points: SQUARE, systemIdtf: 'sc_node' });
  const varPrefixed = createContour(doc, { points: SQUARE, systemIdtf: '_box' });

  const resolved = resolveDocumentForScs(doc);
  assert.equal(resolved.contours.get(named.id)?.scsId, 'box');
  assert.deepEqual(resolved.contours.get(named.id)?.mainIdtfs, []);
  assert.deepEqual(
    [resolved.contours.get(cyrillic.id)?.scsId, resolved.contours.get(cyrillic.id)?.mainIdtfs],
    ['..contour_1', [{ text: 'Коробка', lang: 'lang_ru' }]],
  );
  assert.deepEqual(
    [resolved.contours.get(reserved.id)?.scsId, resolved.contours.get(reserved.id)?.mainIdtfs],
    ['..contour_2', [{ text: 'sc_node' }]],
  );
  assert.deepEqual(
    [resolved.contours.get(varPrefixed.id)?.scsId, resolved.contours.get(varPrefixed.id)?.mainIdtfs],
    ['..contour_3', [{ text: '_box' }]],
  );
  assert.equal(resolved.scopes.size, 5, 'top level plus one scope per contour');
  assert.ok(resolved.scopes.has(NO_PARENT));
  assert.ok(
    resolved.scopes.has(named.id) &&
      resolved.scopes.has(cyrillic.id) &&
      resolved.scopes.has(reserved.id) &&
      resolved.scopes.has(varPrefixed.id),
  );

  const joined = resolved.warnings.join('\n');
  assert.doesNotMatch(joined, /Коробка/);
  assert.match(joined, new RegExp(`Contour "${reserved.id}": idtf "sc_node" is a reserved keynode`));
  assert.match(
    joined,
    new RegExp(`Contour "${varPrefixed.id}": idtf "_box" has a "_" prefix that contradicts contour constancy`),
  );
});

test('sibling contours are ordered so that the contour declaring a referenced pair comes first', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  // Document order: consumer first, provider second — the provider must be emitted first.
  const consumer = createContour(doc, { points: SQUARE });
  const provider = createContour(doc, { points: SQUARE });
  const source = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'src', parentId: provider.id });
  const target = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'tgt', parentId: consumer.id });
  const declared = createPair(doc, {
    scType: EDGE,
    beginId: a.id,
    endId: source.id,
    systemIdtf: 'link',
    parentId: provider.id,
  });
  const using = createPair(doc, { scType: EDGE, beginId: declared.id, endId: target.id, parentId: consumer.id });

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);

  const top = resolved.scopes.get(NO_PARENT);
  assert.ok(top);
  assert.deepEqual(top.contourIds, [provider.id, consumer.id], 'reordered: the provider contour is emitted first');
  assert.deepEqual(resolved.scopes.get(provider.id)?.pairsAfterContours, [declared.id]);
  assert.deepEqual(resolved.scopes.get(consumer.id)?.pairsAfterContours, [using.id]);
});

test('nested sibling contours are ordered via LCA when an inner child declares a referenced pair', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const consumer = createContour(doc, { points: SQUARE });
  const provider = createContour(doc, { points: SQUARE });
  const subProvider = createContour(doc, { points: SQUARE, parentId: provider.id });
  const source = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'src', parentId: subProvider.id });
  const target = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'tgt', parentId: consumer.id });
  const declared = createPair(doc, {
    scType: EDGE,
    beginId: a.id,
    endId: source.id,
    systemIdtf: 'link',
    parentId: subProvider.id,
  });
  const using = createPair(doc, { scType: EDGE, beginId: declared.id, endId: target.id, parentId: consumer.id });

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);
  const top = resolved.scopes.get(NO_PARENT);
  assert.ok(top);
  assert.deepEqual(top.contourIds, [provider.id, consumer.id]);
  assert.deepEqual(resolved.scopes.get(subProvider.id)?.pairsAfterContours, [declared.id]);
  assert.deepEqual(resolved.scopes.get(consumer.id)?.pairsAfterContours, [using.id]);
});

test('sibling contours referencing each other as pair endpoints do not trigger circular contour warnings', () => {
  const doc = createDocument();
  const c1 = createContour(doc, { points: SQUARE, systemIdtf: 'c1' });
  const c2 = createContour(doc, { points: SQUARE, systemIdtf: 'c2' });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', parentId: c1.id });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', parentId: c2.id });
  createPair(doc, { scType: EDGE, beginId: n1.id, endId: c2.id, parentId: c1.id });
  createPair(doc, { scType: EDGE, beginId: n2.id, endId: c1.id, parentId: c2.id });

  const resolved = resolveDocumentForScs(doc);
  assert.deepEqual(resolved.warnings, []);
  assert.deepEqual(resolved.scopes.get(NO_PARENT)?.contourIds, [c1.id, c2.id]);
});

test('C1: cross-contour nodes with identical mainIdtfs or mapped standard keynodes never merge across contours or into links', () => {
  const doc = createDocument();
  const c1 = createContour(doc, { points: SQUARE, systemIdtf: 'c1' });
  const c2 = createContour(doc, { points: SQUARE, systemIdtf: 'c2' });
  createNode(doc, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'Узел' }, parentId: c1.id });
  createNode(doc, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'Узел' }, parentId: c2.id });
  const out1 = writeScs(doc);
  assert.deepEqual(out1.warnings, []);
  assertValidScs(out1.text);
  assert.doesNotMatch(out1.text, /c2 = \[\* \*\]/, 'c2 must not become empty');

  const docStd = createDocument();
  const s1 = createContour(docStd, { points: SQUARE, systemIdtf: 's1' });
  const s2 = createContour(docStd, { points: SQUARE, systemIdtf: 's2' });
  createNode(docStd, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'отношение' }, parentId: s1.id });
  createNode(docStd, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'отношение' }, parentId: s2.id });
  const outStd = writeScs(docStd, { mapStandardKeynodes: true });
  assertValidScs(outStd.text);
  assert.doesNotMatch(outStd.text, /s2 = \[\* \*\]/, 's2 must not become empty under mapStandardKeynodes');

  const docLink = createDocument();
  createNode(docLink, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'relation',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'link_data' },
  });
  const relNode = createNode(docLink, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'отношение' } });
  const targetA = createNode(docLink, { scType: ScType.ConstNode.value, systemIdtf: 'target_a' });
  createPair(docLink, { scType: ARC, beginId: relNode.id, endId: targetA.id });
  const outLink = writeScs(docLink, { mapStandardKeynodes: true });
  assert.doesNotMatch(outLink.text, /relation = \[link_data\];;\nrelation -> target_a/);
});

test('C5: acyclic inter-contour pair chain (c1 -> rootPair -> c2) interleaves cleanly and true contour cycles break validly', () => {
  const doc = createDocument();
  const c2 = createContour(doc, { points: SQUARE, systemIdtf: 'c2' });
  const c1 = createContour(doc, { points: SQUARE, systemIdtf: 'c1' });
  const nRoot = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n_root' });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', parentId: c1.id });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', parentId: c1.id });
  const n3 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n3', parentId: c2.id });
  const p1 = createPair(doc, { scType: EDGE, beginId: n1.id, endId: n2.id, parentId: c1.id });
  const pRoot = createPair(doc, { scType: EDGE, beginId: nRoot.id, endId: p1.id });
  createPair(doc, { scType: EDGE, beginId: pRoot.id, endId: n3.id, parentId: c2.id });

  const exp = writeScs(doc);
  assert.deepEqual(exp.warnings, []);
  assertValidScs(exp.text);
  assert.doesNotThrow(() => readScs(exp.text));
  assert.ok(exp.text.indexOf('c1 = [*') < exp.text.indexOf('c2 = [*'), 'c1 emitted before c2');

  const cycDoc = createDocument();
  const cA = createContour(cycDoc, { points: SQUARE, systemIdtf: 'cA' });
  const cB = createContour(cycDoc, { points: SQUARE, systemIdtf: 'cB' });
  const a1 = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a1', parentId: cA.id });
  const a2 = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a2', parentId: cA.id });
  const b1 = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b1', parentId: cB.id });
  const b2 = createNode(cycDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b2', parentId: cB.id });
  const pA = createPair(cycDoc, { scType: EDGE, beginId: a1.id, endId: a2.id, parentId: cA.id });
  const pB = createPair(cycDoc, { scType: EDGE, beginId: b1.id, endId: b2.id, parentId: cB.id });
  createPair(cycDoc, { scType: EDGE, beginId: pB.id, endId: a1.id, parentId: cA.id });
  createPair(cycDoc, { scType: EDGE, beginId: pA.id, endId: b1.id, parentId: cB.id });

  const cycExp = writeScs(cycDoc);
  assert.ok(cycExp.warnings.some((w) => /cyclic cross-contour alias dependency/.test(w)));
  assertValidScs(cycExp.text);
  assert.doesNotThrow(() => readScs(cycExp.text));
});

test('C6 & m1: visualAliasOfId cycles do not throw, and non-cyclic child of a contour cycle keeps its valid parent', () => {
  const aliasDoc = createDocument();
  const n1 = createNode(aliasDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const n2 = createNode(aliasDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  n1.visualAliasOfId = n2.id;
  n2.visualAliasOfId = n1.id;
  createPair(aliasDoc, { scType: ARC, beginId: n1.id, endId: n2.id });
  const aliasExp = writeScs(aliasDoc);
  assert.ok(aliasExp.warnings.some((w) => /visualAliasOfId cycle broken/.test(w)));
  assertValidScs(aliasExp.text);

  const contourDoc = createDocument();
  const c1 = createContour(contourDoc, { points: SQUARE, systemIdtf: 'c1' });
  const c2 = createContour(contourDoc, { points: SQUARE, systemIdtf: 'c2', parentId: c1.id });
  c1.parentId = c2.id;
  const c3 = createContour(contourDoc, { points: SQUARE, systemIdtf: 'c3', parentId: c1.id });
  const resolved = resolveDocumentForScs(contourDoc);
  assert.equal(resolved.contours.get(c1.id)?.scopeId, NO_PARENT);
  assert.equal(resolved.contours.get(c2.id)?.scopeId, NO_PARENT);
  assert.equal(resolved.contours.get(c3.id)?.scopeId, c1.id, 'non-cyclic child c3 must keep parent c1');
});
