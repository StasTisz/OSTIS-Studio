import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, createDocument, createNode, createPair, validateDocument } from '../src/core/document.ts';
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

  // C4: trailing backslash in URL falls back to `[...]` with warning so `sc-builder` never breaks;
  // reader also handles valid standalone `"file://C:\\"` without throwing.
  const bsRead = readScs('a = "file://C:\\\\";;\n');
  assert.deepEqual(bsRead.warnings, []);
  const bsUrlDoc = createDocument();
  createNode(bsUrlDoc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'win_dir',
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'file://C:\\dir\\' },
  });
  const bsExp = writeScs(bsUrlDoc, { includeLayout: true });
  assert.ok(bsExp.warnings.some((w) => /not a valid SCs "\.\.\." literal/.test(w)));
  assertValidScs(bsExp.text);

  // C8: empty or schemeless URL falls back to `[...]` with warning.
  for (const badUrl of ['', 'plain']) {
    const uDoc = createDocument();
    createNode(uDoc, {
      scType: ScType.ConstNodeLink.value,
      systemIdtf: 'bad_u',
      content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: badUrl },
    });
    const uExp = writeScs(uDoc);
    assert.ok(uExp.warnings.length > 0, `expected warning for url "${badUrl}"`);
    assertValidScs(uExp.text);
  }
});

test('C7, C9, C10, C11, C12, C13, M1, M4, M5, M8, M12, M14 edge cases and stress bounds', () => {
  // C7: underscore-only global identifiers warn on read and fallback on write.
  for (const badId of ['__', '___', '_.', '_..']) {
    const r = readScs(`sc_node -> ${badId};;\n`);
    assert.ok(r.warnings.length > 0, `expected warning reading "${badId}"`);
    const d = createDocument();
    createNode(d, { scType: ScType.ConstNode.value, systemIdtf: badId });
    const w = writeScs(d);
    assert.ok(w.warnings.length > 0, `expected warning writing "${badId}"`);
    assertValidScs(w.text);
  }

  // C9: two nodes with identical systemIdtf and incompatible scType warn and never emit conflicting declarations.
  const dupDoc = createDocument();
  createNode(dupDoc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'dup_name' });
  createNode(dupDoc, { scType: ScType.ConstNodeTuple.value, systemIdtf: 'dup_name' });
  const dupExp = writeScs(dupDoc);
  assert.ok(dupExp.warnings.some((w) => /conflicting type/.test(w)));
  assertValidScs(dupExp.text);

  // C10: valid scs.g4 constructs (vector after `;`, spaced `_ [...]`, UTF-8 BOM).
  assert.deepEqual(readScs('a -> b; < c; d >;;\n').warnings, []);
  assert.deepEqual(readScs('a -> _ [hello];;\n').warnings, []);
  assert.deepEqual(readScs('x = _ [hello];;\n').warnings, []);
  assert.deepEqual(readScs('\uFEFFa -> b;;\n').warnings, []);

  // C11: deep nesting throws ScsParseError (not RangeError), and 15 000 flat chain parses cleanly.
  const deepContours = `${'[* '.repeat(400)}a -> b;;${' *]'.repeat(400)};;\n`;
  assert.throws(
    () => readScs(deepContours),
    (err: unknown) => err instanceof ScsParseError,
  );

  const flatChain = Array.from({ length: 15_000 }, (_, i) => `n${i} -> n${i + 1};;`).join('\n') + '\n';
  const flatRes = readScs(flatChain);
  assert.equal(byKind(flatRes.document, 'pair').length, 15_000);

  // C12: reserved keynode in attribute position is rejected by parser and never folded into attr: by exporter.
  assert.throws(
    () => readScs('a -> sc_node_class: b;;\n'),
    (err: unknown) => err instanceof ScsParseError,
  );
  const attrDoc = createDocument();
  const nA = createNode(attrDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const nB = createNode(attrDoc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const nKey = createNode(attrDoc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'sc_node_class' });
  const pAB = createPair(attrDoc, { scType: ScType.ConstPermPosArc.value, beginId: nA.id, endId: nB.id });
  createPair(attrDoc, { scType: ScType.ConstPermPosArc.value, beginId: nKey.id, endId: pAB.id });
  const attrExp = writeScs(attrDoc);
  assert.doesNotMatch(attrExp.text, /sc_node_class:/);
  assertValidScs(attrExp.text);

  // C13 / O1: reverse anonymous helper chain of 500 nodes runs fast (< 500ms) and stays compact.
  const chainDoc = createDocument();
  const root = createNode(chainDoc, { scType: ScType.ConstNode.value, systemIdtf: 'root' });
  const leaf = createNode(chainDoc, { scType: ScType.ConstNode.value, systemIdtf: 'leaf' });
  const helpers = Array.from({ length: 500 }, () => createNode(chainDoc, { scType: ScType.ConstNode.value }));
  createPair(chainDoc, { scType: ScType.ConstPermPosArc.value, beginId: root.id, endId: helpers[499]!.id });
  for (let i = 499; i > 0; i--) {
    createPair(chainDoc, { scType: ScType.ConstPermPosArc.value, beginId: helpers[i]!.id, endId: helpers[i - 1]!.id });
  }
  createPair(chainDoc, { scType: ScType.ConstPermPosArc.value, beginId: helpers[0]!.id, endId: leaf.id });
  const t0 = performance.now();
  const chainExp = writeScs(chainDoc);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected <500ms for 500-node reverse chain, got ${elapsedMs.toFixed(1)}ms`);
  assert.ok(chainExp.text.length < 100_000, `expected bounded output size, got ${chainExp.text.length}`);
  assertValidScs(chainExp.text);

  // M1: named links inside contours keep contour scope without phantom root duplicates.
  const m1Used = readScs('c = [* my_link = [hello];; a -> my_link;; *];;\n');
  const m1UsedLinks = byKind(m1Used.document, 'node').filter((n) => n.systemIdtf === 'my_link');
  assert.equal(m1UsedLinks.length, 1);
  assert.notEqual(m1UsedLinks[0]!.parentId, '0');
  const m1Lonely = readScs('c = [* lonely_link = [hello];; *];;\n');
  const m1LonelyLinks = byKind(m1Lonely.document, 'node').filter((n) => n.systemIdtf === 'lonely_link');
  assert.equal(m1LonelyLinks.length, 1);
  assert.notEqual(m1LonelyLinks[0]!.parentId, '0');

  // M4: explicit `foldMainIdtf: false` overrides `layout.foldMainIdtf: true`.
  const m4Doc = createDocument();
  createNode(m4Doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_x',
    mainIdtfs: { lang_ru: 'Икс' },
  });
  const m4WithLayout = writeScs(m4Doc, { includeLayout: true }).text;
  const m4Unfolded = readScs(m4WithLayout, { foldMainIdtf: false });
  assert.ok(
    byKind(m4Unfolded.document, 'node').some((n) => n.content.data === 'Икс'),
    'explicit foldMainIdtf: false must keep link unfolded even with layout block',
  );

  // M5: `emitMainIdtf: false` suppresses `=> nrel_main_idtf:` on folded subordinate blocks.
  const m5Doc = createDocument();
  const host = createNode(m5Doc, { scType: ScType.ConstNode.value, systemIdtf: 'host' });
  const rel = createNode(m5Doc, { scType: ScType.ConstNodeNonRole.value, systemIdtf: 'nrel_rel' });
  const sub = createNode(m5Doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'sub_node',
    mainIdtfs: { lang_ru: 'Скрытая метка' },
  });
  const m5Leaf = createNode(m5Doc, { scType: ScType.ConstNode.value, systemIdtf: 'leaf' });
  const hostPair = createPair(m5Doc, { scType: ScType.ConstCommonArc.value, beginId: host.id, endId: sub.id });
  createPair(m5Doc, { scType: ScType.ConstPermPosArc.value, beginId: rel.id, endId: hostPair.id });
  createPair(m5Doc, { scType: ScType.ConstPermPosArc.value, beginId: sub.id, endId: m5Leaf.id });
  const m5Exp = writeScs(m5Doc, { emitMainIdtf: false });
  assert.doesNotMatch(m5Exp.text, /nrel_main_idtf/);
  assert.doesNotMatch(m5Exp.text, /Скрытая метка/);

  // M8: standalone VarNodeLink URL downgrades cleanly to const on w1 and converges with 0 warnings on w2.
  const m8Doc = createDocument();
  createNode(m8Doc, {
    scType: ScType.VarNodeLink.value,
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
  });
  const m8w1 = writeScs(m8Doc);
  assert.ok(m8w1.warnings.some((w) => /downgraded to const/.test(w)));
  assertValidScs(m8w1.text);
  assert.match(m8w1.text, /^\.\.node_1 = "https:\/\/ostis\.net";;/);
  const m8w2 = writeScs(readScs(m8w1.text).document);
  assert.deepEqual(m8w2.warnings, []);
  assert.equal(m8w2.text, m8w1.text);

  // M12: `(sc_node_class -> x)` as connector expression (with or without attrs) throws ScsParseError.
  assert.throws(
    () => readScs('@p = (sc_node_class -> x);; r -> @p;;\n'),
    (err: unknown) => err instanceof ScsParseError,
  );
  assert.throws(
    () => readScs('@p = (sc_node_class -> rrel_1: x);; r -> @p;;\n'),
    (err: unknown) => err instanceof ScsParseError,
  );
  assert.throws(
    () => readScs('r -> (sc_node_class -> x);;\n'),
    (err: unknown) => err instanceof ScsParseError,
  );

  // C10: deprecated `<` followed by `; > d;;` must stay a connector rather than mis-parsing as `< c; >` vector.
  const depLtGt = readScs('a -> b; < c; > d;;\n');
  assert.equal(byKind(depLtGt.document, 'pair').length, 3);

  // M11: same-language `=> nrel_main_idtf:` targets sort canonically regardless of element insertion order.
  const makeTwoRu = (first: string, second: string): string => {
    const d = createDocument();
    const a = createNode(d, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
    const l1 = createNode(d, {
      scType: ScType.ConstNodeLink.value,
      content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: first },
    });
    const l2 = createNode(d, {
      scType: ScType.ConstNodeLink.value,
      content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: second },
    });
    const ru = createNode(d, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
    const nrel = createNode(d, { scType: ScType.ConstNodeNonRole.value, systemIdtf: 'nrel_main_idtf' });
    const p1 = createPair(d, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: l1.id });
    const p2 = createPair(d, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: l2.id });
    createPair(d, { scType: ScType.ConstPermPosArc.value, beginId: nrel.id, endId: p1.id });
    createPair(d, { scType: ScType.ConstPermPosArc.value, beginId: nrel.id, endId: p2.id });
    createPair(d, { scType: ScType.ConstPermPosArc.value, beginId: ru.id, endId: l1.id });
    createPair(d, { scType: ScType.ConstPermPosArc.value, beginId: ru.id, endId: l2.id });
    return writeScs(d).text;
  };
  assert.equal(makeTwoRu('Бета', 'Альфа'), makeTwoRu('Альфа', 'Бета'));

  // M14: anonymous `... = [hello];;` and `... = [* a -> b;; *];;` round-trip with 0 warnings.
  for (const anonAssign of ['... = [hello];;\n', '... = [* a -> b;; *];;\n']) {
    const r = readScs(anonAssign);
    assert.deepEqual(r.warnings, []);
    const w = writeScs(r.document);
    assert.deepEqual(w.warnings, []);
    assert.doesNotMatch(w.text, /nrel_main_idtf: \[\.\.\.\]/);
    assertValidScs(w.text);
  }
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
