import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const METASYSTEM_SAMPLES_DIR = new URL('../standards/metasystem-samples/', import.meta.url);

function readSampleText(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, METASYSTEM_SAMPLES_DIR)), 'utf8');
}

function readSampleBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(name, METASYSTEM_SAMPLES_DIR))));
}

const STRUCTURAL_KEYNODE_CASES: readonly [string, number, number][] = [
  ['sc_node', ScType.ConstNode.value, ScType.VarNode.value],
  ['sc_node_tuple', ScType.ConstNodeTuple.value, ScType.VarNodeTuple.value],
  ['sc_node_structure', ScType.ConstNodeStructure.value, ScType.VarNodeStructure.value],
  ['sc_node_role_relation', ScType.ConstNodeRole.value, ScType.VarNodeRole.value],
  ['sc_node_non_role_relation', ScType.ConstNodeNonRole.value, ScType.VarNodeNonRole.value],
  ['sc_node_class', ScType.ConstNodeClass.value, ScType.VarNodeClass.value],
  ['sc_node_superclass', ScType.ConstNodeSuperclass.value, ScType.VarNodeSuperclass.value],
  ['sc_node_material', ScType.ConstNodeMaterial.value, ScType.VarNodeMaterial.value],
  ['sc_link', ScType.ConstNodeLink.value, ScType.VarNodeLink.value],
  ['sc_link_class', ScType.ConstNodeLinkClass.value, ScType.VarNodeLinkClass.value],
];

test('all 10 structural keynodes fold cleanly onto anonymous (...) nodes inside (* ... *) and at top-level', () => {
  for (const [keynode, expectedConst] of STRUCTURAL_KEYNODE_CASES) {
    // 1. Nested inside (* ... *) on an anonymous target node
    const nestedSrc = `
      host => nrel_rel: ...
      (*
        <- ${keynode};;
        <- singletone;;
      *);;
    `;
    const nested = readScs(nestedSrc);
    assert.deepEqual(nested.warnings, [], `Expected 0 read warnings for nested ${keynode}`);
    assert.deepEqual(validateDocument(nested.document), []);

    const nestedNodes = byKind(nested.document, 'node');
    assert.equal(
      nestedNodes.some((n) => n.systemIdtf === keynode),
      false,
      `Nested ${keynode} must fold into ScType rather than creating a literal "${keynode}" node`,
    );
    const anonNode = nestedNodes.find((n) => n.systemIdtf === '');
    assert.ok(anonNode, `Expected anonymous node for nested ${keynode}`);
    assert.equal(anonNode.scType, expectedConst, `Expected ScType 0x${expectedConst.toString(16)} for ${keynode}`);

    const exported = writeScs(nested.document);
    assert.deepEqual(exported.warnings, [], `Expected 0 write warnings for nested ${keynode}`);
    assertValidScs(exported.text);

    const reimported = readScs(exported.text);
    assert.deepEqual(reimported.warnings, [], `Expected 0 re-import warnings for nested ${keynode}`);

    // 2. Standalone top-level declaration on anonymous node
    const topSrc = `${keynode} -> ...;;\n`;
    const top = readScs(topSrc);
    assert.deepEqual(top.warnings, [], `Expected 0 read warnings for top-level ${keynode}`);
    const topNodes = byKind(top.document, 'node');
    assert.equal(topNodes.length, 1);
    assert.equal(topNodes[0]?.systemIdtf, '');
    assert.equal(topNodes[0]?.scType, expectedConst);
    const topExported = writeScs(top.document);
    assert.deepEqual(topExported.warnings, [], `Expected 0 write warnings for top-level ${keynode}`);
    assertValidScs(topExported.text);
  }
});

test('variable anonymous nodes (_...) fold structural keynodes as Var ScTypes with 0 warnings', () => {
  for (const [keynode, , expectedVar] of STRUCTURAL_KEYNODE_CASES) {
    const src = `
      host => nrel_rel: _...
      (*
        <- ${keynode};;
      *);;
    `;
    const read = readScs(src);
    assert.deepEqual(read.warnings, [], `Expected 0 read warnings for _... + ${keynode}`);
    const anonNode = byKind(read.document, 'node').find((n) => n.systemIdtf === '');
    assert.ok(anonNode, `Expected anonymous var node for ${keynode}`);
    assert.equal(anonNode.scType, expectedVar);

    const exported = writeScs(read.document);
    assert.deepEqual(exported.warnings, [], `Expected 0 write warnings for _... + ${keynode}`);
    assertValidScs(exported.text);
    assert.deepEqual(readScs(exported.text).warnings, []);
  }
});

test('anonymous structural folding handles aliases, subject blocks, sets, compatible merges, conflicts, and contours', () => {
  // Valid sc-builder forms: target position, set item, alias, compatible combination (both orders)
  const validSrc = `
    target_a <- ... (* <- sc_node_role_relation;; *);;
    owner -> { ... (* <- sc_node;; <- sc_node_class;; *); ... (* <- sc_node_tuple;; <- sc_node;; *) };;
    @sup = ...;;
    @sup <- sc_node_superclass;;
    owner -> @sup;;
    owner -> [* a -> b;; *] (* <- sc_node_structure;; *);;
    owner -> [pattern] (* <- sc_link_class;; *);;
  `;
  const ok = readScs(validSrc);
  assert.deepEqual(ok.warnings, []);
  assert.deepEqual(validateDocument(ok.document), []);

  // Subject-position `(* ... *)` is parsed for backwards compatibility with an explicit sc-builder warning (M9)
  const subjectBlock = readScs('... (* <- sc_node_role_relation;; *) -> target_a;;\n');
  assert.equal(subjectBlock.warnings.length, 1);
  assert.match(subjectBlock.warnings[0]!, /not supported by sc-builder/);
  const subjAnon = byKind(subjectBlock.document, 'node').find((n) => n.systemIdtf === '');
  assert.equal(subjAnon?.scType, ScType.ConstNodeRole.value);

  const anonTypes = byKind(ok.document, 'node')
    .filter((n) => n.systemIdtf === '' && n.content.kind === 'empty')
    .map((n) => n.scType)
    .sort((a, b) => a - b);
  assert.deepEqual(
    anonTypes,
    [
      ScType.ConstNodeTuple.value,
      ScType.ConstNodeRole.value,
      ScType.ConstNodeClass.value,
      ScType.ConstNodeSuperclass.value,
    ].sort((a, b) => a - b),
  );

  const exported = writeScs(ok.document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);

  // Conflicting declarations on anonymous node and inline contour emit clean warnings
  const conflictAnon = readScs('host -> ... (* <- sc_node_tuple;; <- sc_node_class;; *);;\n');
  assert.equal(conflictAnon.warnings.length, 1);
  assert.match(conflictAnon.warnings[0]!, /conflicting type declarations/);

  const conflictContour = readScs('host -> [* a -> b;; *] (* <- sc_node_tuple;; *);;\n');
  assert.equal(conflictContour.warnings.length, 1);
  assert.match(conflictContour.warnings[0]!, /conflicting type declarations/);

  // Named contour with conflicting top-level or cross-scope declaration warns and keeps sc_node_structure
  const namedContourConflict = readScs('c = [* a -> b;; *];;\nouter = [* c <- sc_node_tuple;; c -> x;; *];;\n');
  assert.equal(namedContourConflict.warnings.length, 1);
  assert.match(namedContourConflict.warnings[0]!, /incompatible with sc_node_structure/);
  const proxyC = byKind(namedContourConflict.document, 'node').find((n) => n.systemIdtf === 'c');
  assert.equal(proxyC?.scType, ScType.ConstNodeStructure.value);
  const namedContourExport = writeScs(namedContourConflict.document);
  assert.deepEqual(namedContourExport.warnings, []);
  assert.doesNotMatch(namedContourExport.text, /sc_node_tuple/);
  assertValidScs(namedContourExport.text);

  // Deprecated 0.6 keynode inside (* ... *) on anonymous node warns and upgrades to 0.10
  const deprecated = readScs('host -> ... (* <- sc_node_norole_relation;; *);;\n');
  assert.equal(deprecated.warnings.length, 1);
  assert.match(deprecated.warnings[0]!, /sc_node_non_role_relation/);
  const depAnon = byKind(deprecated.document, 'node').find((n) => n.systemIdtf === '');
  assert.equal(depAnon?.scType, ScType.ConstNodeNonRole.value);
  assert.deepEqual(writeScs(deprecated.document).warnings, []);
});

test('reserved keynodes referenced as semantic entities (not type declarations) are preserved and export validly', () => {
  // Mirrors real ostis-metasystem / ims.ostis.kb patterns like `=> nrel_first_domain: sc_node_class;`
  // and `section_subjdomain_entities -> rrel_key_sc_element: sc_node; sc_common_edge;;`
  const src = `
    nrel_duplicate_construction_file
      => nrel_first_domain: sc_node_class;
      => nrel_using_constants: { sc_node_class; file };;
    section_entities -> rrel_key_sc_element: sc_node; sc_common_edge;;
  `;
  const read = readScs(src);
  assert.deepEqual(read.warnings, []);

  const sysIds = new Set(byKind(read.document, 'node').map((n) => n.systemIdtf));
  assert.ok(sysIds.has('sc_node_class'), 'sc_node_class as relation target stays a semantic node');
  assert.ok(sysIds.has('sc_node'), 'sc_node in rrel_key_sc_element stays a semantic node');
  assert.ok(sysIds.has('sc_common_edge'), 'sc_common_edge stays a semantic node');

  const exported = writeScs(read.document);
  assert.deepEqual(exported.warnings, [], 'active reserved keynodes export with 0 warnings');
  assertValidScs(exported.text);
  assert.match(exported.text, /\bsc_node_class\b/, 'sc_node_class must not be renamed to ..node_N');
  assert.match(exported.text, /\bsc_node\b/, 'sc_node must not be renamed to ..node_N');
  assert.match(exported.text, /\bsc_common_edge\b/, 'sc_common_edge must not be renamed to ..node_N');
  assert.doesNotMatch(exported.text, /sc_node_class\s*<-\s*sc_node\b/, 'no false sc_node_class <- sc_node declaration');
  assert.deepEqual(readScs(exported.text).warnings, []);

  // Attributed arc from a type keynode (`sc_node_tuple -> rrel_1: elem;;`) warns on both read and write for sc-builder compatibility (C12).
  const attributedTypeArc = readScs('sc_node_tuple -> rrel_1: elem;;\n');
  assert.equal(attributedTypeArc.warnings.length, 1);
  assert.match(attributedTypeArc.warnings[0]!, /sc-builder/);
  assert.ok(byKind(attributedTypeArc.document, 'node').some((n) => n.systemIdtf === 'sc_node_tuple'));
  const attributedExport = writeScs(attributedTypeArc.document);
  assert.ok(attributedExport.warnings.some((w) => /attributed "->" arc from type keynode/.test(w)));
});

test('ostis_metasystem_components_specification.scs folds every nested sc_node_tuple with 0 read/write warnings', () => {
  const src = readSampleText('ostis_metasystem_components_specification.scs');
  const read = readScs(src);
  assert.deepEqual(read.warnings, []);
  assert.deepEqual(validateDocument(read.document), []);

  const nodes = byKind(read.document, 'node');
  assert.equal(
    nodes.some((n) => n.systemIdtf === 'sc_node_tuple'),
    false,
    'No literal sc_node_tuple node may remain after parsing nested (* <- sc_node_tuple;; *)',
  );

  // Every nrel_alternative_addresses target anonymous node must have ConstNodeTuple type.
  const nrelAltNodes = new Set(nodes.filter((n) => n.systemIdtf === 'nrel_alternative_addresses').map((n) => n.id));
  const pairs = byKind(read.document, 'pair');
  const altPairIds = new Set(pairs.filter((p) => nrelAltNodes.has(p.beginId)).map((p) => p.endId));
  assert.equal(altPairIds.size, 14, 'Expected 14 nrel_alternative_addresses arcs in fixture');
  for (const pairId of altPairIds) {
    const pair = read.document.elements.get(pairId);
    assert.equal(pair?.kind, 'pair');
    const target = read.document.elements.get(pair.endId);
    assert.equal(target?.kind, 'node');
    assert.equal(target.scType, ScType.ConstNodeTuple.value, 'Anonymous alternative addresses node must be Tuple');
  }

  const exported = writeScs(read.document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);

  const reimported = readScs(exported.text);
  assert.deepEqual(reimported.warnings, []);
  const reexported = writeScs(reimported.document);
  assert.deepEqual(reexported.warnings, []);
  assertValidScs(reexported.text);
});

test('remaining real metasystem fixtures round-trip with 0 read/write warnings and valid SCs 0.10', () => {
  for (const name of ['ostis_standard_specification.scs', 'metasystem_decomposition.scs']) {
    const read = readScs(readSampleText(name));
    assert.deepEqual(read.warnings, [], `Expected 0 read warnings for ${name}`);
    assert.deepEqual(validateDocument(read.document), [], `Expected valid document for ${name}`);

    const exported = writeScs(read.document);
    assert.deepEqual(exported.warnings, [], `Expected 0 write warnings for ${name}`);
    assertValidScs(exported.text);

    const reimported = readScs(exported.text);
    assert.deepEqual(reimported.warnings, [], `Expected 0 re-import warnings for ${name}`);
    assert.deepEqual(writeScs(reimported.document).warnings, [], `Expected 0 re-export warnings for ${name}`);
  }

  const gwf = readGwf(readSampleBytes('metasystem.gwf'));
  assert.deepEqual(gwf.warnings, []);
  assert.deepEqual(validateDocument(gwf.document), []);
  const gwfExported = writeScs(gwf.document);
  assert.deepEqual(gwfExported.warnings, []);
  assertValidScs(gwfExported.text);
  assert.deepEqual(readScs(gwfExported.text).warnings, []);
});
