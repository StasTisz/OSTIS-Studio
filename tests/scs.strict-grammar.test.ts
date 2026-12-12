import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
import { isScsIdtfConst, isValidScsSystemIdtf, SCS_RESERVED_KEYNODES } from '../src/serialization/scs/mapping.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { lookupStandardKeynode, STANDARD_KEYNODE_SYSTEM_IDS } from '../src/serialization/scs/standardKeynodes.ts';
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
    sc_node_not_relation -> concept_legacy_cls;;
    sc_node_class -> concept_legacy_cls;;
    sc_node_struct -> s_main;;
    sc_node#a | sc_arc_access#m | sc_node#b;;
  `;
  const { document, warnings } = readScs(src);
  assert.equal(warnings.length, 5);
  assert.ok(warnings[0]?.includes('sc_node_norole_relation') && warnings[0]?.includes('sc_node_non_role_relation'));
  assert.ok(warnings[1]?.includes('sc_node_norole_relation') && warnings[1]?.includes('sc_node_non_role_relation'));
  assert.ok(warnings[2]?.includes('sc_node_not_relation') && warnings[2]?.includes('sc_node_class'));
  assert.ok(warnings[3]?.includes('sc_node_struct') && warnings[3]?.includes('sc_node_structure'));
  assert.ok(warnings[4]?.includes('sc_arc_access') && warnings[4]?.includes('sc_membership_arc'));

  const nodes = byKind(document, 'node');
  assert.equal(nodes.find((n) => n.systemIdtf === 'nrel_x')?.scType, ScType.ConstNodeNonRole.value);
  assert.equal(nodes.find((n) => n.systemIdtf === 'nrel_y')?.scType, ScType.ConstNodeNonRole.value);
  assert.equal(nodes.find((n) => n.systemIdtf === 'concept_legacy_cls')?.scType, ScType.ConstNodeClass.value);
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

const ALLOWED_LOCK_SC_TYPES: Readonly<Record<string, ScType>> = {
  ConstNode: ScType.ConstNode,
  ConstNodeTuple: ScType.ConstNodeTuple,
  ConstNodeStructure: ScType.ConstNodeStructure,
  ConstNodeRole: ScType.ConstNodeRole,
  ConstNodeNonRole: ScType.ConstNodeNonRole,
  ConstNodeClass: ScType.ConstNodeClass,
  ConstNodeSuperclass: ScType.ConstNodeSuperclass,
  ConstNodeMaterial: ScType.ConstNodeMaterial,
  ConstNodeLink: ScType.ConstNodeLink,
  ConstNodeLinkClass: ScType.ConstNodeLinkClass,
};

interface KeynodesLockFile {
  readonly schemaVersion: number;
  readonly groups: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

test('standards/keynodes.lock.json unconditionally validates STANDARD_KEYNODE_SYSTEM_IDS and Stage 2 / component keynodes', () => {
  const lockPath = fileURLToPath(new URL('../standards/keynodes.lock.json', import.meta.url));
  assert.ok(existsSync(lockPath), 'standards/keynodes.lock.json must be committed in standards/');

  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as KeynodesLockFile;
  assert.equal(lock.schemaVersion, 1);

  const ostisStandard = lock.groups.ostisStandard;
  const componentManager = lock.groups.componentManager;
  const scMachineActions = lock.groups.scMachineActionsAndEvents;
  assert.ok(ostisStandard && componentManager && scMachineActions, 'All 3 canonical keynode groups must be present');

  const allLockedIds = new Set<string>();
  for (const [groupName, entries] of Object.entries(lock.groups)) {
    assert.ok(Object.keys(entries).length > 0, `Keynode group "${groupName}" must not be empty`);
    for (const [id, typeName] of Object.entries(entries)) {
      assert.ok(
        isValidScsSystemIdtf(id) && isScsIdtfConst(id),
        `Locked keynode "${id}" in ${groupName} must be a valid constant SCs system identifier`,
      );
      assert.equal(
        SCS_RESERVED_KEYNODES.has(id),
        false,
        `Locked keynode "${id}" in ${groupName} must not collide with reserved grammar prefixes`,
      );
      assert.ok(
        Object.hasOwn(ALLOWED_LOCK_SC_TYPES, typeName),
        `Locked keynode "${id}" in ${groupName} has unknown ScType "${typeName}"`,
      );
      allLockedIds.add(id);
    }
  }

  for (const id of STANDARD_KEYNODE_SYSTEM_IDS) {
    assert.ok(
      Object.hasOwn(ostisStandard, id),
      `Keynode "${id}" in standardKeynodes.ts is missing from standards/keynodes.lock.json (groups.ostisStandard)`,
    );
  }
  assert.equal(
    Object.keys(ostisStandard).length,
    STANDARD_KEYNODE_SYSTEM_IDS.length,
    'groups.ostisStandard in standards/keynodes.lock.json must match STANDARD_KEYNODE_SYSTEM_IDS 1:1',
  );

  // Spot-check that standardKeynodes.ts semantic mapping agrees with keynodes.lock.json ScTypes.
  const semanticProbes: readonly [string, string, ScType][] = [
    ['Русский язык', 'lang_ru', ScType.ConstNodeClass],
    ['основной sc-идентификатор*', 'nrel_main_idtf', ScType.ConstNodeNonRole],
    ["ключевой sc-элемент'", 'rrel_key_sc_element', ScType.ConstNodeRole],
  ];
  for (const [label, expectedId, expectedType] of semanticProbes) {
    const resolved = lookupStandardKeynode({
      scType: expectedType.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: label },
      content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
    });
    assert.equal(resolved, expectedId);
    assert.equal(ALLOWED_LOCK_SC_TYPES[ostisStandard[expectedId]!], expectedType);
  }

  const requiredMetasystemAndStage2 = [
    'concept_reusable_component_specification',
    'concept_reusable_component',
    'concept_reusable_kb_component',
    'concept_reusable_interface_component',
    'nrel_component_dependencies',
    'nrel_component_address',
    'nrel_installation_method',
    'concept_github_url',
    'action',
    'action_initiated',
    'action_finished',
    'action_finished_successfully',
    'action_finished_unsuccessfully',
    'nrel_result',
    'rrel_1',
    'rrel_2',
  ];
  for (const id of requiredMetasystemAndStage2) {
    assert.ok(allLockedIds.has(id), `Required metasystem / Stage 2 keynode "${id}" missing from keynodes.lock.json`);
  }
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
