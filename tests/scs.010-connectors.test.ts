import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byKind, createDocument, createNode, createPair, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import {
  SC_TYPE_TO_SCS_CONNECTOR,
  SCS_ACTIVE_CONNECTOR_TABLE,
  SCS_DEPRECATED_CONNECTOR_TABLE,
} from '../src/serialization/scs/connectorTable.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { resolveDocumentForScs } from '../src/serialization/scs/resolve.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

test('lossless round-trip of all 105 active connectors from scs.g4 (54 unique ScType bitmasks)', () => {
  const entries = Object.entries(SCS_ACTIVE_CONNECTOR_TABLE);
  assert.equal(entries.length, 105);
  assert.equal(SC_TYPE_TO_SCS_CONNECTOR.size, 54);

  for (const [connector, spec] of entries) {
    const src = `left_${spec.scType.toString(16)} ${connector} right_${spec.scType.toString(16)};;\n`;
    const parsed = readScs(src);
    assert.deepEqual(parsed.warnings, [], `Unexpected warnings for "${connector}"`);
    assert.deepEqual(validateDocument(parsed.document), []);

    const pairs = byKind(parsed.document, 'pair');
    assert.equal(pairs.length, 1, `Expected 1 pair for "${connector}"`);
    const pair = pairs[0]!;
    assert.equal(pair.scType, spec.scType, `Bitmask mismatch for "${connector}"`);

    const nodes = byKind(parsed.document, 'node');
    const leftNode = nodes.find((n) => n.systemIdtf.startsWith('left_'));
    const rightNode = nodes.find((n) => n.systemIdtf.startsWith('right_'));
    assert.ok(leftNode && rightNode);
    if (spec.reversed) {
      assert.equal(pair.beginId, rightNode.id, `Reversed "${connector}" beginId`);
      assert.equal(pair.endId, leftNode.id, `Reversed "${connector}" endId`);
    } else {
      assert.equal(pair.beginId, leftNode.id, `Forward "${connector}" beginId`);
      assert.equal(pair.endId, rightNode.id, `Forward "${connector}" endId`);
    }

    const exported = writeScs(parsed.document);
    assertValidScs(exported.text);
    const canonicalConn = SC_TYPE_TO_SCS_CONNECTOR.get(spec.scType)!;
    assert.ok(
      exported.text.includes(` ${canonicalConn} `),
      `Expected canonical connector "${canonicalConn}" in export for "${connector}": ${exported.text}`,
    );

    // Second round-trip preserves exact 16-bit scType.
    const reparsed = readScs(exported.text);
    assert.equal(byKind(reparsed.document, 'pair')[0]?.scType, spec.scType, `Round-trip lost bits for "${connector}"`);
  }
});

test('all 8 deprecated connectors emit warnings on read and upgrade cleanly on export', () => {
  const entries = Object.entries(SCS_DEPRECATED_CONNECTOR_TABLE);
  assert.equal(entries.length, 8);

  for (const [connector, spec] of entries) {
    const parsed = readScs(`src_a ${connector} dst_b;;\n`);
    assert.equal(parsed.warnings.length, 1, `Expected 1 deprecation warning for "${connector}"`);
    assert.match(parsed.warnings[0] ?? '', /Deprecated connector/);

    const pair = byKind(parsed.document, 'pair')[0];
    assert.equal(pair?.scType, spec.scType, `Bitmask mismatch for deprecated "${connector}"`);

    const exported = writeScs(parsed.document);
    assertValidScs(exported.text);
    const canonicalConn = SC_TYPE_TO_SCS_CONNECTOR.get(spec.scType)!;
    assert.ok(
      exported.text.includes(` ${canonicalConn} `),
      `Expected "${canonicalConn}" for deprecated "${connector}"`,
    );
  }
});

test('sc_link, sc_link_class, URL literals, and ScType.combine declaration merging', () => {
  const src = `
    sc_link -> plain_link; empty_link;;
    sc_link_class -> class_link;;
    sc_node -> combined_cls;;
    sc_node_class -> combined_cls;;
    sc_node_class -> conflict_node;;
    sc_node_tuple -> conflict_node;;

    plain_link = [hello];;
    class_link = [class text];;
    web_ref = "https://ostis.net/docs";;
    subject -> "https://example.org/inline";;
    sc_link_class -> [inline class];;
    sc_node_superclass -> [bad link];;
  `;
  const parsed = readScs(src);
  assert.equal(parsed.warnings.length, 2, `Expected 2 conflict warnings, got: ${parsed.warnings.join('; ')}`);
  assert.match(parsed.warnings[0] ?? '', /conflicting type declarations/);
  assert.match(parsed.warnings[1] ?? '', /conflicting type declarations/);

  const nodes = byKind(parsed.document, 'node');
  const byIdtf = (idtf: string) => nodes.find((n) => n.systemIdtf === idtf);
  assert.equal(byIdtf('empty_link')?.scType, ScType.ConstNodeLink.value);
  assert.equal(byIdtf('plain_link')?.scType, ScType.ConstNodeLink.value);
  assert.equal(byIdtf('class_link')?.scType, ScType.ConstNodeLinkClass.value);
  assert.equal(byIdtf('combined_cls')?.scType, ScType.ConstNodeClass.value);
  assert.equal(byIdtf('conflict_node')?.scType, ScType.ConstNodeClass.value);

  const webRef = byIdtf('web_ref');
  assert.equal(webRef?.content.kind, 'url');
  assert.equal(webRef?.scType, ScType.ConstNodeLink.value);

  const inlineClass = nodes.find((n) => n.content.data === 'inline class');
  assert.equal(inlineClass?.scType, ScType.ConstNodeLinkClass.value);

  const inlineUrl = nodes.find((n) => n.content.data === 'https://example.org/inline');
  assert.equal(inlineUrl?.content.kind, 'url');
  assert.equal(inlineUrl?.scType, ScType.ConstNodeLink.value);

  const exported = writeScs(parsed.document);
  assertValidScs(exported.text);
  assert.match(exported.text, /empty_link <- sc_link;;/);
  assert.match(exported.text, /class_link <- sc_link_class;;/);
  assert.match(exported.text, /web_ref = "https:\/\/ostis\.net\/docs";;/);
  assert.match(exported.text, /"https:\/\/example\.org\/inline"/);
});

test('visualAliasOfId merges visual clones in resolveDocumentForScs/writeScs without duplicate nodes or decls', () => {
  // 1. From readScs clones (lang_ru and nrel_rel used multiple times)
  const scsSrc = `
    sc_node_class -> lang_ru;;
    sc_node_non_role_relation -> nrel_rel;;
    a => nrel_rel: b;;
    b => nrel_rel: c;;
    a => nrel_rel: [One] (* <- lang_ru;; *);;
    b => nrel_rel: [Two] (* <- lang_ru;; *);;
  `;
  const parsed = readScs(scsSrc);
  const langNodes = byKind(parsed.document, 'node').filter((n) => n.systemIdtf === 'lang_ru');
  assert.equal(langNodes.length, 2);
  assert.equal(langNodes[0]?.visualAliasOfId, undefined);
  assert.equal(langNodes[1]?.visualAliasOfId, langNodes[0]?.id);

  const nrelNodes = byKind(parsed.document, 'node').filter((n) => n.systemIdtf === 'nrel_rel');
  assert.equal(nrelNodes.length, 4);
  for (const clone of nrelNodes.slice(1)) {
    assert.equal(clone.visualAliasOfId, nrelNodes[0]?.id);
  }

  const resolvedFromScs = resolveDocumentForScs(parsed.document);
  assert.equal([...resolvedFromScs.nodes.values()].filter((n) => n.scsId === 'lang_ru').length, 1);
  assert.equal([...resolvedFromScs.nodes.values()].filter((n) => n.scsId === 'nrel_rel').length, 1);

  // 2. Manual SCg document with Cyrillic visualAliasOfId clone must not allocate phantom ..node_N
  const doc = createDocument();
  const canonical = createNode(doc, { scType: ScType.ConstNodeClass.value, mainIdtfs: { lang_ru: 'Самолёт' } });
  const clone = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    mainIdtfs: { lang_ru: 'Самолёт' },
    visualAliasOfId: canonical.id,
  });
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'boeing_1' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'boeing_2' });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: canonical.id, endId: a.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: clone.id, endId: b.id });

  const resolvedManual = resolveDocumentForScs(doc);
  assert.equal(resolvedManual.nodes.has(clone.id), false);
  assert.equal(resolvedManual.nodes.size, 3);
  const exportedManual = writeScs(doc);
  assertValidScs(exportedManual.text);
  assert.equal((exportedManual.text.match(/nrel_main_idtf: \[Самолёт\] \(\* <- lang_ru;; \*\)/g) ?? []).length, 1);
  assert.match(
    exportedManual.text,
    /\.\.node_1\n\s+<- sc_node_class;\n\s+=> nrel_main_idtf: \[Самолёт\] \(\* <- lang_ru;; \*\);\n\s+->\n\s+boeing_1;\n\s+boeing_2;;/,
  );
});

test('prefix heuristic sets inferredScType without mutating undeclared node.scType', () => {
  const { document, warnings } = readScs('concept_animal -> cat;; concept_animal => nrel_sound: [meow];;\n');
  assert.deepEqual(warnings, []);

  const nodes = byKind(document, 'node');
  const concept = nodes.find((n) => n.systemIdtf === 'concept_animal');
  const nrel = nodes.find((n) => n.systemIdtf === 'nrel_sound');
  const cat = nodes.find((n) => n.systemIdtf === 'cat');

  assert.equal(concept?.scType, ScType.ConstNode.value);
  assert.equal(concept?.inferredScType, ScType.ConstNodeClass.value);

  assert.equal(nrel?.scType, ScType.ConstNode.value);
  assert.equal(nrel?.inferredScType, ScType.ConstNodeNonRole.value);

  assert.equal(cat?.scType, ScType.ConstNode.value);
  assert.equal(cat?.inferredScType, undefined);

  const exported = writeScs(document);
  assertValidScs(exported.text);
  assert.equal(exported.text.includes('sc_node_class'), false);
  assert.equal(exported.text.includes('sc_node_non_role_relation'), false);
});
