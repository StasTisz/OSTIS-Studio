import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import type { ScgDocument } from '../src/core/model.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType, isVarNodeScType } from '../src/core/types.ts';
import { GWF_LEGACY_TYPE_KEY } from '../src/serialization/gwf/format.ts';
import { mapNodeToScs, mapPairToScs } from '../src/serialization/scs/mapping.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const ARC = ScType.ConstPermPosArc.value;
const EDGE = ScType.ConstCommonArc.value;
const NEG = ScType.ConstPermNegArc.value;

const textOf = (doc: ScgDocument, options?: Parameters<typeof writeScs>[1]): string => {
  const result = writeScs(doc, options);
  assertValidScs(result.text);
  return result.text;
};

test('an empty document produces empty text and no warnings', () => {
  const result = writeScs(createDocument());
  assert.deepEqual(result, { text: '', warnings: [] });
});

test('an isolated plain node is declared with its keynode', () => {
  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  assert.equal(textOf(doc), 'a <- sc_node;;\n');
});

test('all canonical OSTIS 0.10 node/pair types and legacy GWF variants produce their keynodes and connectors', () => {
  const doc = createDocument();
  const nodeTypes = [...CANONICAL_NODE_TYPES_010, ScType.ConstNodeMaterial.value, ScType.VarNodeMaterial.value];
  const createdNodes = nodeTypes.map((scType, index) => {
    const prefix = isVarNodeScType(scType) ? `_n_${index}` : `n_${index}`;
    return createNode(doc, { scType, systemIdtf: prefix });
  });

  const firstNode = createdNodes[0];
  const secondNode = createdNodes[1];
  assert.ok(firstNode && secondNode);

  for (const scType of CANONICAL_PAIR_TYPES_010) {
    createPair(doc, { scType, beginId: firstNode.id, endId: secondNode.id });
  }

  const result = writeScs(doc);
  assertValidScs(result.text);

  for (const node of createdNodes.slice(2)) {
    const decl = `${node.systemIdtf} <- ${mapNodeToScs(node.scType).keynode};;`;
    assert.ok(result.text.includes(decl), decl);
  }
  assert.equal(result.text.match(/<- sc_node;;/g)?.length, 1, 'only the var general node declares plain sc_node');

  for (const scType of CANONICAL_PAIR_TYPES_010) {
    const predicate = `${mapPairToScs(scType).connector} ${secondNode.systemIdtf}`;
    assert.ok(result.text.includes(predicate), predicate);
  }
  assert.ok(result.warnings.some((warning) => /unspecified constancy/.test(warning)));

  const legacyDoc = createDocument();
  const l1 = createNode(legacyDoc, { scType: ScType.ConstNode.value, systemIdtf: 'l1' });
  const l2 = createNode(legacyDoc, { scType: ScType.ConstNode.value, systemIdtf: 'l2' });
  createPair(legacyDoc, {
    scType: ScType.ConstFuzArc.value,
    beginId: l1.id,
    endId: l2.id,
    extra: { [GWF_LEGACY_TYPE_KEY]: 'arc/const/fuz/temp' },
  });
  createPair(legacyDoc, {
    scType: ScType.VarFuzArc.value,
    beginId: l1.id,
    endId: l2.id,
    extra: { [GWF_LEGACY_TYPE_KEY]: 'arc/var/fuz/temp' },
  });
  const legacyResult = writeScs(legacyDoc);
  assertValidScs(legacyResult.text);
  assert.equal(legacyResult.warnings.filter((warning) => /temporal fuzzy arc/.test(warning)).length, 2);
});

test('sc-links: every content kind, var prefix, and escaped specials', () => {
  const doc = createDocument();
  const content = (kind: 'string' | 'int' | 'real' | 'data', data: string) => ({
    kind,
    mimeType: '',
    fileName: '',
    visible: true,
    data,
  });
  createNode(doc, { scType: ScType.ConstNode.value, content: content('string', 'hello') });
  createNode(doc, { scType: ScType.ConstNode.value, content: content('int', '42') });
  createNode(doc, { scType: ScType.ConstNode.value, content: content('real', '3.14') });
  createNode(doc, { scType: ScType.ConstNode.value, content: content('data', 'iVBORw0KGgo=') });
  createNode(doc, { scType: ScType.VarNode.value, content: content('string', 'vtext') });
  createNode(doc, { scType: ScType.ConstNode.value, content: content('string', '*hello [world] \\ end*') });

  const result = writeScs(doc);
  assertValidScs(result.text);
  assert.equal(
    result.text,
    [
      '..node_1 = [hello];;',
      '..node_2 = [42];;',
      '..node_3 = [3.14];;',
      '..node_4 = [iVBORw0KGgo=];;',
      '.._node_5 = _[vtext];;',
      '..node_6 = [\\*hello \\[world\\] \\\\ end\\*];;',
      '',
    ].join('\n'),
  );
  assert.deepEqual(result.warnings, ['Binary content embedded as base64 text in sc-link']);
});

test('sc-links: sc_link_class is emitted for group nodes, other node subtypes warn and are omitted', () => {
  const doc = createDocument();
  const linkClass = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'class link' },
  });
  const linkSuper = createNode(doc, {
    scType: ScType.ConstNodeSuperclass.value,
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'abstract link' },
  });

  const result = writeScs(doc);
  assertValidScs(result.text);
  assert.equal(
    result.text,
    ['..node_1 = [class link];;', '..node_1 <- sc_link_class;;', '..node_2 = [abstract link];;', ''].join('\n'),
  );
  assert.ok(!result.text.includes('sc_node_superclass'));
  assert.deepEqual(result.warnings, [
    `Node "${linkSuper.id}": sc-link cannot also have node type "sc_node_superclass" in sc-machine 0.10; exported as sc-link`,
  ]);
  void linkClass;
});

test('a cyrillic mainIdtf goes to nrel_main_idtf (* <- lang_ru;; *) when enabled, and only the declaration remains when disabled', () => {
  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, mainIdtfs: { lang_ru: 'Марс' } });
  assert.equal(
    textOf(doc),
    '..node_1 => nrel_main_idtf: [Марс] (* <- lang_ru;; *);;\n',
    'the main idtf sentence declares the node, so no type decl',
  );
  assert.equal(textOf(doc, { emitMainIdtf: false }), '..node_1 <- sc_node;;\n');
});

test('a pair loses its bus: the edge starts at the owner node', () => {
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
  createPair(doc, { scType: ARC, beginId: bus.id, endId: b.id });
  assert.equal(textOf(doc), 'a -> b;;\n');
});

test('pairs on pairs: the alias is declared strictly before its use', () => {
  const twoLevels = createDocument();
  const a = createNode(twoLevels, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(twoLevels, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const first = createPair(twoLevels, { scType: ARC, beginId: a.id, endId: b.id });
  createPair(twoLevels, { scType: EDGE, beginId: first.id, endId: b.id });
  assert.equal(textOf(twoLevels), ['@pair_1 = (a -> b);;', '@pair_1 => b;;', ''].join('\n'));

  const threeLevels = createDocument();
  const a3 = createNode(threeLevels, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b3 = createNode(threeLevels, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const p1 = createPair(threeLevels, { scType: ARC, beginId: a3.id, endId: b3.id });
  const p2 = createPair(threeLevels, { scType: EDGE, beginId: p1.id, endId: b3.id });
  createPair(threeLevels, { scType: NEG, beginId: p2.id, endId: b3.id });
  assert.equal(
    textOf(threeLevels),
    ['@pair_1 = (a -> b);;', '@pair_2 = (@pair_1 => b);;', '@pair_2 -|> b;;', ''].join('\n'),
  );
});

test('nested contours indent their contents; an empty contour is [* *]', () => {
  const doc = createDocument();
  const outer = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 80 },
    ],
  });
  const inner = createContour(doc, {
    points: [
      { x: 5, y: 5 },
      { x: 60, y: 5 },
      { x: 60, y: 50 },
    ],
    parentId: outer.id,
  });
  createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n', parentId: inner.id });
  createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  });

  assert.equal(
    textOf(doc),
    [
      '..contour_1 = [*',
      '  ..contour_2 = [*',
      '    n <- sc_node;;',
      '  *];;',
      '*];;',
      '..contour_3 = [* *];;',
      '',
    ].join('\n'),
  );
});

test('an outer pair used inside a contour is emitted before the contour block', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 90, y: 0 },
      { x: 90, y: 70 },
    ],
  });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', parentId: contour.id });
  const outer = createPair(doc, { scType: EDGE, beginId: a.id, endId: b.id, systemIdtf: 'link' });
  createPair(doc, { scType: EDGE, beginId: outer.id, endId: b.id, parentId: contour.id });

  const expected = [
    '@pair_1 = (a => b);;',
    '@pair_1 => nrel_main_idtf: [link];;',
    '',
    '..contour_1 = [*',
    '  @pair_1 => b;;',
    '*];;',
    '',
  ].join('\n');
  assert.equal(textOf(doc), expected);
  assert.equal(textOf(doc, { emitMainIdtf: false }), expected.replace('@pair_1 => nrel_main_idtf: [link];;\n', ''));
});

test('an inner pair used outside is declared by its contour before the outer pair', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 90, y: 0 },
      { x: 90, y: 70 },
    ],
  });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', parentId: contour.id });
  const inner = createPair(doc, {
    scType: EDGE,
    beginId: a.id,
    endId: b.id,
    systemIdtf: 'inner',
    parentId: contour.id,
  });
  createPair(doc, { scType: EDGE, beginId: inner.id, endId: a.id });

  assert.equal(
    textOf(doc),
    [
      '..contour_1 = [*',
      '  @pair_1 = (a => b);;',
      '  @pair_1 => nrel_main_idtf: [inner];;',
      '*];;',
      '',
      '@pair_1 => a;;',
      '',
    ].join('\n'),
  );
});

test('nested sibling contour declaring a referenced pair is emitted before the consumer contour', () => {
  const doc = createDocument();
  const sq = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const consumer = createContour(doc, { points: sq, systemIdtf: 'consumer' });
  const provider = createContour(doc, { points: sq, systemIdtf: 'provider' });
  const subProvider = createContour(doc, { points: sq, systemIdtf: 'sub_provider', parentId: provider.id });
  const src = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'src', parentId: subProvider.id });
  const tgt = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'tgt', parentId: consumer.id });
  const declared = createPair(doc, { scType: EDGE, beginId: a.id, endId: src.id, parentId: subProvider.id });
  createPair(doc, { scType: EDGE, beginId: declared.id, endId: tgt.id, parentId: consumer.id });

  const result = writeScs(doc);
  assert.deepEqual(result.warnings, []);
  assertValidScs(result.text);
  assert.ok(result.text.indexOf('provider = [*') < result.text.indexOf('consumer = [*'));
});

test('declarations for the same name in the same scope are emitted once', () => {
  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'dup' });
  createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'dup' });
  assert.equal(textOf(doc), 'dup <- sc_node;;\n');
});

test('a pair identifier is emitted as its main idtf, not as a system name', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const middle = createPair(doc, { scType: ARC, beginId: a.id, endId: b.id, mainIdtfs: { lang_ru: 'связь' } });
  createPair(doc, { scType: EDGE, beginId: middle.id, endId: b.id });
  assert.equal(
    textOf(doc),
    ['@pair_1 = (a -> b);;', '@pair_1 => nrel_main_idtf: [связь] (* <- lang_ru;; *);;', '@pair_1 => b;;', ''].join(
      '\n',
    ),
  );
});

test('writeScs gracefully handles malformed documents with warnings while emitting valid SCs', () => {
  const doc = createDocument();
  const validNode = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'orphan_child',
    parentId: 'missing_contour_404',
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: validNode.id,
    endId: 'missing_target_404',
  });
  // Node with invalid systemIdtf (Cyrillic/spaces) must fall back to local ID + nrel_main_idtf
  createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'Недопустимый ID с пробелами',
  });
  // URL link lacking a scheme must warn and fall back to `[...]` content literal
  createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'not-a-valid-url' },
  });

  const result = writeScs(doc);
  assertValidScs(result.text);
  assert.ok(result.warnings.some((w) => /missing parent contour "missing_contour_404"/.test(w)));
  assert.ok(result.warnings.some((w) => /missing/i.test(w) && /missing_target_404|endpoint/i.test(w)));
  assert.ok(result.text.includes('orphan_child <- sc_node;;'));
  assert.ok(result.text.includes('[Недопустимый ID с пробелами]'));
  assert.ok(result.text.includes('[not-a-valid-url]'));
  assert.equal(result.text.includes('"not-a-valid-url"'), false);
});

test('writeScs honors emitMainIdtf: false together with includeLayout: true and stays valid SCs', () => {
  const doc = createDocument();
  const a = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_a',
    mainIdtfs: { lang_ru: 'Концепт А' },
    pos: { x: 111, y: 222 },
  });
  const b = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'node_b',
    pos: { x: 333, y: 444 },
  });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });

  const out = writeScs(doc, { emitMainIdtf: false, includeLayout: true });
  assert.deepEqual(out.warnings, []);
  assertValidScs(out.text);
  assert.equal(out.text.includes('nrel_main_idtf'), false);
  assert.ok(out.text.includes('@ostis-studio-layout:v1'));
});
