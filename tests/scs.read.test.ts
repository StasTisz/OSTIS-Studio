import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byKind, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs, ScsParseError } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { loadSample } from './helpers/samples.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

test('readScs parses comments, node types, forward/reversed connectors, attributes, and ; lists', () => {
  const src = `
    // Line comment
    /* Multi-line
       comment */
    sc_node_class -> concept_a;;
    concept_b <- sc_node_class;;
    sc_node_non_role_relation -> nrel_rel;;
    concept_a
      => nrel_rel: concept_b;
      -> rrel_role:: concept_c;;
    concept_d <= nrel_rel: concept_b;;
    a _-> b;;
    c -|> d;;
    e /> f;;
    g ..> h;;
    i <=> j;;
    k <-_ l;;
    m <=_ n;;
  `;
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  const nodes = byKind(document, 'node');
  const conceptA = nodes.find((n) => n.systemIdtf === 'concept_a');
  const conceptB = nodes.find((n) => n.systemIdtf === 'concept_b');
  const conceptD = nodes.find((n) => n.systemIdtf === 'concept_d');
  assert.equal(conceptA?.scType, ScType.ConstNodeClass.value);
  assert.equal(conceptB?.scType, ScType.ConstNodeClass.value);

  const pairs = byKind(document, 'pair');
  // Reversed `concept_d <= nrel_rel: concept_b` swaps begin/end so beginId is concept_b -> concept_d!
  const reversedEdge = pairs.find(
    (p) => p.scType === ScType.ConstCommonArc.value && p.beginId === conceptB?.id && p.endId === conceptD?.id,
  );
  assert.ok(reversedEdge, 'reversed "<=" edge should swap beginId and endId');
});

test('readScs parses internal (* ... *), sc-links with escaped chars, URLs, contours, sets, vectors, lvl1, and @aliases', () => {
  const src = `
    sc_node_structure -> outer_contour;;
    outer_contour = [*
      sc_node_class -> concept_threat;;
      concept_threat => nrel_main_idtf: [Угроза \\[1\\] \\* \\\\] (* <- lang_ru;; *);;
      var_node = _[temp];;
      ref_doc = "https://ostis.net/doc";;
      @p = (concept_threat -> ...);;
      container -> rrel_item: @p;;
      { item1; item2 } -> group_elem;;
      < vec1; vec2 > -> ordered_elem;;
      sc_node#lvl1_a | sc_main_arc#lvl1_arc | sc_node#lvl1_b;;
    *];;
  `;
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  const contours = byKind(document, 'contour');
  assert.equal(contours.length, 1);
  assert.equal(contours[0]?.systemIdtf, 'outer_contour');

  const nodes = byKind(document, 'node');
  const conceptThreat = nodes.find((n) => n.systemIdtf === 'concept_threat');
  assert.equal(
    conceptThreat?.mainIdtfs['lang_ru'],
    'Угроза [1] * \\',
    'default foldMainIdtf folds unescaped sc-link directly into node.mainIdtfs',
  );
  const rawDoc = readScs(src, { foldMainIdtf: false }).document;
  const rawEscapedLink = byKind(rawDoc, 'node').find((n) => n.content.data === 'Угроза [1] * \\');
  assert.ok(rawEscapedLink, 'raw mode keeps escaped sc-link node with unescaped content');
  const varLink = nodes.find((n) => n.systemIdtf === 'var_node');
  assert.equal(varLink?.content.data, 'temp');
  assert.equal(varLink?.scType, ScType.VarNodeLink.value);
  const urlLink = nodes.find((n) => n.systemIdtf === 'ref_doc');
  assert.equal(urlLink?.content.kind, 'url');
  assert.equal(urlLink?.content.data, 'https://ostis.net/doc');
  assert.equal(urlLink?.scType, ScType.ConstNodeLink.value);

  const scsOut = writeScs(document);
  assertValidScs(scsOut.text);
});

test('readScs reports ScsParseError with line, column, and reason on invalid syntax', () => {
  const negativeCases: readonly [string, string, RegExp][] = [
    ['missing ;; terminator', 'a -> b;\n', /expected|unexpected|;;|eof/i],
    ['undeclared @alias', '@missing -> b;;', /@missing|alias|undeclared|unknown/i],
    ['unclosed block comment', '/* unclosed comment', /comment|unclosed|eof/i],
    ['unescaped [* in content', 'a -> [*invalid];;', /contour|content|unexpected|\[\*/i],
    ['unclosed contour', 'c = [*\n  a -> b;;\n', /unclosed|contour|\*\]|eof/i],
    ['unclosed content literal', 'a = [abc\n', /unclosed|content|eof/i],
    ['unclosed URL literal', 'a = "https://ostis.net\n', /unclosed|url|string|eof/i],
    ['absent -/> connector', 'a -/> b;;\n', /unexpected|connector|-\/>|token/i],
    ['invalid _[* syntax', 'a = _[*bad];;\n', /_\[\*|valid|syntax/i],
    ['unclosed set literal', 'a -> { b; c;;\n', /expected|}|unclosed|set|unexpected/i],
    [
      'reserved keynode in attribute position',
      'a -> sc_node_class: b;;\n',
      /sc_node_class|reserved|attribute|keynode/i,
    ],
    ['missing target after connector', 'a -> ;;\n', /expected|unexpected|;;/i],
    ['invalid escape sequence in content', 'a = [he\\nllo];;\n', /escape|\\n|invalid/i],
    ['trailing semicolon before ;;', 'a -> b; ;;\n', /unexpected|;|expected/i],
  ];

  for (const [label, src, expectedRe] of negativeCases) {
    assert.throws(
      () => readScs(src),
      (err: unknown) =>
        err instanceof ScsParseError && err.line >= 1 && err.column >= 1 && expectedRe.test(err.message),
      `${label}: expected ScsParseError matching ${expectedRe}`,
    );
  }
});

test('readScs reports explicit warnings on deprecated connectors and conflicting sc_node_* declarations', () => {
  const dep = readScs('a > b;;\nc <> d;;\n');
  assert.deepEqual(validateDocument(dep.document), []);
  assert.equal(byKind(dep.document, 'pair').length, 2);
  assert.ok(dep.warnings.length >= 2, 'deprecated connectors must report warnings');
  assert.ok(dep.warnings.some((w) => /deprecated/i.test(w)));

  const conflict = readScs('dup <- sc_node_class;; dup <- sc_node_tuple;;\n');
  assert.deepEqual(validateDocument(conflict.document), []);
  assert.ok(
    conflict.warnings.some((w) => /conflict|incompatible|type/i.test(w)),
    `expected type conflict warning, got: ${conflict.warnings.join('; ')}`,
  );
});

test('round-trips sun_system.gwf, mercury.gwf, and lab ontology+template snippets through readScs -> writeScs -> assertValidScs', () => {
  for (const name of ['sun_system.gwf', 'mercury.gwf']) {
    const gwfDoc = readGwf(loadSample(name)).document;
    const scs1 = writeScs(gwfDoc);
    assertValidScs(scs1.text);

    const { document: imported, warnings } = readScs(scs1.text);
    assert.deepEqual(warnings, [], `${name} import warnings`);
    assert.deepEqual(validateDocument(imported), [], `${name} document validation`);

    const scs2 = writeScs(imported);
    assertValidScs(scs2.text);
  }

  const labSnippet = `
    sc_node_structure -> semantic_neighborhood_1; template_fail_2;;
    semantic_neighborhood_1 = [*
      sc_node_class -> concept_threat;;
      concept_threat
        => nrel_main_idtf: [Угроза] (* <- lang_ru;; *);
        => nrel_main_idtf: [Threat] (* <- lang_en;; *);
        <= nrel_subdividing: sub_1 (* -> concept_malware;; *);
        -> rrel_example: WannaCry;;
    *];;
    template_fail_2 = [*
      concept_threat _-> _tf_threat;;
      _tf_threat _=> nrel_threatens:: _tf_threat;;
    *];;
  `;
  const { document: labDoc, warnings: labWarnings } = readScs(labSnippet);
  assert.deepEqual(labWarnings, []);
  assert.deepEqual(validateDocument(labDoc), []);
  const labOut = writeScs(labDoc);
  assertValidScs(labOut.text);
});
