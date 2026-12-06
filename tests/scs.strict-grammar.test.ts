import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { STANDARD_KEYNODE_SYSTEM_IDS } from '../src/serialization/scs/standardKeynodes.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

test('strict scs.g4 grammar rejects invalid constructs that sc-builder rejects', () => {
  const invalidCases: readonly [string, string][] = [
    ['level-1 type#name in idtf_common', 'sc_node_class#foo -> bar;;\n'],
    ['empty standalone sentence ;;', ';;\n'],
    ['empty internal sentence block (* *)', 'a (* *);;\n'],
    ['semicolon connector chaining inside (* ... *)', 'a (* -> b; -> c;; *);;\n'],
    ['empty set {}', 'a -> {};;\n'],
    ['empty vector <>', 'a -> <>;;\n'],
    ['trailing semicolon inside set { b; }', 'a -> { b; };;\n'],
    ['trailing semicolon inside vector < b; >', 'a -> < b; >;;\n'],
    ['unescaped ] inside ![...]!', 'a -> ![bad]text]!;;\n'],
    ['unknown level-1 prefix', 'unknown_prefix#a | sc_main_arc#b | sc_node#c;;\n'],
    ['non-connector middle prefix in sentence_lvl1', 'sc_node#a | sc_node#b | sc_node#c;;\n'],
  ];

  for (const [label, sample] of invalidCases) {
    assert.throws(
      () => readScs(sample),
      (err: unknown) => err instanceof ScsParseError,
      `Expected ScsParseError for: ${label}`,
    );
  }
});

test('sentence_lvl1 resolves sc_membership_arc, sc_main_arc, and variable arc names accurately', () => {
  const src = `
    sc_node#a | sc_membership_arc#m_const | sc_node#b;;
    sc_node#c | sc_membership_arc#_m_var | sc_node#d;;
    sc_node#e | sc_main_arc#_main_var | sc_node#f;;
  `;
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  const pairs = byKind(document, 'pair');
  assert.equal(pairs.length, 3);
  assert.equal(pairs[0]?.scType, ScType.ConstMembershipArc.value);
  assert.equal(pairs[1]?.scType, ScType.VarMembershipArc.value);
  assert.equal(pairs[2]?.scType, ScType.VarPermPosArc.value);
});

test('deprecated 0.6 keynodes emit warnings with canonical 0.10 replacements', () => {
  const src = `
    sc_node_norole_relation -> nrel_x;;
    nrel_y <- sc_node_norole_relation;;
    sc_node_struct -> s_main;;
    sc_node#a | sc_arc_access#m | sc_node#b;;
  `;
  const { document, warnings } = readScs(src);
  assert.equal(warnings.length, 4);
  assert.ok(warnings[0]?.includes('sc_node_norole_relation') && warnings[0]?.includes('sc_node_non_role_relation'));
  assert.ok(warnings[1]?.includes('sc_node_norole_relation') && warnings[1]?.includes('sc_node_non_role_relation'));
  assert.ok(warnings[2]?.includes('sc_node_struct') && warnings[2]?.includes('sc_node_structure'));
  assert.ok(warnings[3]?.includes('sc_arc_access') && warnings[3]?.includes('sc_membership_arc'));

  const nodes = byKind(document, 'node');
  assert.equal(nodes.find((n) => n.systemIdtf === 'nrel_x')?.scType, ScType.ConstNodeNonRole.value);
  assert.equal(nodes.find((n) => n.systemIdtf === 'nrel_y')?.scType, ScType.ConstNodeNonRole.value);
  assert.equal(nodes.find((n) => n.systemIdtf === 's_main')?.scType, ScType.ConstNodeStructure.value);
  assert.equal(byKind(document, 'pair')[0]?.scType, ScType.ConstMembershipArc.value);
});

test('URL sc-link literals round-trip cleanly with escaped quotes and backslashes', () => {
  const src = 'ref = "https://ostis.net/a\\"b\\\\c";;\n';
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  const urlNode = byKind(document, 'node').find((n) => n.systemIdtf === 'ref');
  assert.equal(urlNode?.content.kind, 'url');
  assert.equal(urlNode?.content.data, 'https://ostis.net/a"b\\\\c');

  const exported = writeScs(document).text;
  assertValidScs(exported);
  const reimported = readScs(exported);
  const urlNode2 = byKind(reimported.document, 'node').find((n) => n.systemIdtf === 'ref');
  assert.equal(urlNode2?.content.data, urlNode?.content.data);
});

test('every system identifier in standardKeynodes.ts exists in local ostis-standard/identifiers.scs when available', () => {
  const idtfPath = fileURLToPath(
    new URL('../standards/ostis-standard/translated_scs/identifiers.scs', import.meta.url),
  );
  if (!existsSync(idtfPath)) return;

  const stdText = readFileSync(idtfPath, 'utf8');
  for (const id of STANDARD_KEYNODE_SYSTEM_IDS) {
    const regex = new RegExp(`\\b${id}\\b`);
    assert.ok(regex.test(stdText), `Keynode "${id}" in standardKeynodes.ts was not found in ostis-standard`);
  }
});
