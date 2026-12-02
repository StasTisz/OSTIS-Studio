import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import type { ScgDocument } from '../src/core/model.ts';
import { allNodeTypeAliases, allPairTypeAliases } from '../src/core/types.ts';
import { mapPairToScs } from '../src/serialization/scs/mapping.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const ARC = 'pair/const/pos/perm/orient/accessory';
const EDGE = 'pair/const/-/-/orient';
const NEG = 'pair/const/neg/perm/orient/accessory';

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
  createNode(doc, { type: 'node/const/general', idtf: 'a' });
  assert.equal(textOf(doc), 'a <- sc_node;;\n');
});

test('all 17 node types and all 19 pair types produce their keynodes and connectors', () => {
  const doc = createDocument();
  const nodeTypes = allNodeTypeAliases();
  const createdNodes = nodeTypes.map((type, index) => {
    const isVar = type.startsWith('node/var/');
    const prefix = isVar ? `_n_${index}` : `n_${index}`;
    return createNode(doc, { type, idtf: prefix });
  });

  const firstNode = createdNodes[0];
  const secondNode = createdNodes[1];
  assert.ok(firstNode && secondNode);

  const pairTypes = allPairTypeAliases();
  for (const type of pairTypes) {
    createPair(doc, { type, beginId: firstNode.id, endId: secondNode.id });
  }

  const result = writeScs(doc);
  assertValidScs(result.text);

  const decls = [
    'n_2 <- sc_node_superclass;;',
    'n_3 <- sc_node_material;;',
    'n_4 <- sc_node_structure;;',
    'n_5 <- sc_node_tuple;;',
    'n_6 <- sc_node_role_relation;;',
    'n_7 <- sc_node_non_role_relation;;',
    'n_8 <- sc_node_class;;',
    '_n_9 <- sc_node;;',
    '_n_10 <- sc_node_superclass;;',
    '_n_11 <- sc_node_material;;',
    '_n_12 <- sc_node_structure;;',
    '_n_13 <- sc_node_tuple;;',
    '_n_14 <- sc_node_role_relation;;',
    '_n_15 <- sc_node_non_role_relation;;',
    '_n_16 <- sc_node_class;;',
  ];
  for (const decl of decls) assert.ok(result.text.includes(decl), decl);
  assert.equal(result.text.match(/<- sc_node;;/g)?.length, 1, 'only the var general node declares plain sc_node');

  for (const pairType of pairTypes) {
    const sentence = `${firstNode.idtf} ${mapPairToScs(pairType).connector} ${secondNode.idtf};;`;
    assert.ok(result.text.includes(sentence), sentence);
  }
  assert.equal(result.warnings.filter((warning) => /temporal fuzzy arc/.test(warning)).length, 2);
  assert.ok(result.warnings.some((warning) => /unspecified constancy/.test(warning)));
  assert.equal(result.warnings.length, 3);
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
  createNode(doc, { type: 'node/const/general', content: content('string', 'hello') });
  createNode(doc, { type: 'node/const/general', content: content('int', '42') });
  createNode(doc, { type: 'node/const/general', content: content('real', '3.14') });
  createNode(doc, { type: 'node/const/general', content: content('data', 'iVBORw0KGgo=') });
  createNode(doc, { type: 'node/var/general', content: content('string', 'vtext') });
  createNode(doc, { type: 'node/const/general', content: content('string', '*hello [world] \\ end*') });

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
    type: 'node/const/group',
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'class link' },
  });
  const linkSuper = createNode(doc, {
    type: 'node/const/abstract',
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

test('a cyrillic idtf goes to nrel_main_idtf when enabled, and only the declaration remains when disabled', () => {
  const doc = createDocument();
  createNode(doc, { type: 'node/const/general', idtf: 'Марс' });
  assert.equal(
    textOf(doc),
    '..node_1 => nrel_main_idtf: [Марс];;\n',
    'the main idtf sentence declares the node, so no type decl',
  );
  assert.equal(textOf(doc, { emitMainIdtf: false }), '..node_1 <- sc_node;;\n');
});

test('a pair loses its bus: the edge starts at the owner node', () => {
  const doc = createDocument();
  const a = createNode(doc, { type: 'node/const/general', idtf: 'a' });
  const b = createNode(doc, { type: 'node/const/general', idtf: 'b' });
  const bus = createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  createPair(doc, { type: ARC, beginId: bus.id, endId: b.id });
  assert.equal(textOf(doc), 'a -> b;;\n');
});

test('pairs on pairs: the alias is declared strictly before its use', () => {
  const twoLevels = createDocument();
  const a = createNode(twoLevels, { type: 'node/const/general', idtf: 'a' });
  const b = createNode(twoLevels, { type: 'node/const/general', idtf: 'b' });
  const first = createPair(twoLevels, { type: ARC, beginId: a.id, endId: b.id });
  createPair(twoLevels, { type: EDGE, beginId: first.id, endId: b.id });
  assert.equal(textOf(twoLevels), ['@pair_1 = (a -> b);;', '@pair_1 => b;;', ''].join('\n'));

  const threeLevels = createDocument();
  const a3 = createNode(threeLevels, { type: 'node/const/general', idtf: 'a' });
  const b3 = createNode(threeLevels, { type: 'node/const/general', idtf: 'b' });
  const p1 = createPair(threeLevels, { type: ARC, beginId: a3.id, endId: b3.id });
  const p2 = createPair(threeLevels, { type: EDGE, beginId: p1.id, endId: b3.id });
  createPair(threeLevels, { type: NEG, beginId: p2.id, endId: b3.id });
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
  createNode(doc, { type: 'node/const/general', idtf: 'n', parentId: inner.id });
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
  const a = createNode(doc, { type: 'node/const/general', idtf: 'a' });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 90, y: 0 },
      { x: 90, y: 70 },
    ],
  });
  const b = createNode(doc, { type: 'node/const/general', idtf: 'b', parentId: contour.id });
  const outer = createPair(doc, { type: EDGE, beginId: a.id, endId: b.id, idtf: 'link' });
  createPair(doc, { type: EDGE, beginId: outer.id, endId: b.id, parentId: contour.id });

  const expected = [
    '@pair_1 = (a => b);;',
    '@pair_1 => nrel_main_idtf: [link];;',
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
  const a = createNode(doc, { type: 'node/const/general', idtf: 'a' });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 90, y: 0 },
      { x: 90, y: 70 },
    ],
  });
  const b = createNode(doc, { type: 'node/const/general', idtf: 'b', parentId: contour.id });
  const inner = createPair(doc, { type: EDGE, beginId: a.id, endId: b.id, idtf: 'inner', parentId: contour.id });
  createPair(doc, { type: EDGE, beginId: inner.id, endId: a.id });

  assert.equal(
    textOf(doc),
    [
      '..contour_1 = [*',
      '  @pair_1 = (a => b);;',
      '  @pair_1 => nrel_main_idtf: [inner];;',
      '*];;',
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
  const a = createNode(doc, { type: 'node/const/general', idtf: 'a' });
  const consumer = createContour(doc, { points: sq, idtf: 'consumer' });
  const provider = createContour(doc, { points: sq, idtf: 'provider' });
  const subProvider = createContour(doc, { points: sq, idtf: 'sub_provider', parentId: provider.id });
  const src = createNode(doc, { type: 'node/const/general', idtf: 'src', parentId: subProvider.id });
  const tgt = createNode(doc, { type: 'node/const/general', idtf: 'tgt', parentId: consumer.id });
  const declared = createPair(doc, { type: EDGE, beginId: a.id, endId: src.id, parentId: subProvider.id });
  createPair(doc, { type: EDGE, beginId: declared.id, endId: tgt.id, parentId: consumer.id });

  const result = writeScs(doc);
  assert.deepEqual(result.warnings, []);
  assertValidScs(result.text);
  assert.ok(result.text.indexOf('provider = [*') < result.text.indexOf('consumer = [*'));
});

test('declarations for the same name in the same scope are emitted once', () => {
  const doc = createDocument();
  createNode(doc, { type: 'node/const/general', idtf: 'dup' });
  createNode(doc, { type: 'node/const/general', idtf: 'dup' });
  assert.equal(textOf(doc), 'dup <- sc_node;;\n');
});

test('a pair identifier is emitted as its main idtf, not as a system name', () => {
  const doc = createDocument();
  const a = createNode(doc, { type: 'node/const/general', idtf: 'a' });
  const b = createNode(doc, { type: 'node/const/general', idtf: 'b' });
  const middle = createPair(doc, { type: ARC, beginId: a.id, endId: b.id, idtf: 'связь' });
  createPair(doc, { type: EDGE, beginId: middle.id, endId: b.id });
  assert.equal(
    textOf(doc),
    ['@pair_1 = (a -> b);;', '@pair_1 => nrel_main_idtf: [связь];;', '@pair_1 => b;;', ''].join('\n'),
  );
});
