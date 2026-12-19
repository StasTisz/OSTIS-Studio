import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SetMainIdtfCommand, SetSystemIdtfCommand } from '../src/core/commands.ts';
import { createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { CommandHistory, cloneElement } from '../src/core/history.ts';
import { classifyLegacyIdtf, getDisplayIdtf, isSystemIdtfConst, isValidSystemIdtf } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { resolveDocumentForScs } from '../src/serialization/scs/resolve.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const SQUARE = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

test('identifier helpers validate ID_SYSTEM, const/var prefix, fallback order, and legacy GWF classification', () => {
  assert.equal(isValidSystemIdtf('concept_threat'), true);
  assert.equal(isValidSystemIdtf('..node_1'), true);
  assert.equal(isValidSystemIdtf('.._var_2'), true);
  assert.equal(isValidSystemIdtf('...'), false);
  assert.equal(isValidSystemIdtf('_...'), false);
  assert.equal(isValidSystemIdtf('.._'), false);
  assert.equal(isValidSystemIdtf('Угроза'), false);
  assert.equal(isValidSystemIdtf('has space'), false);

  assert.equal(isSystemIdtfConst('concept_a'), true);
  assert.equal(isSystemIdtfConst('..node_1'), true);
  assert.equal(isSystemIdtfConst('_x'), false);
  assert.equal(isSystemIdtfConst('.._x'), false);

  assert.equal(getDisplayIdtf({ systemIdtf: 'sun', mainIdtfs: { lang_ru: 'Солнце', lang_en: 'Sun' } }), 'Солнце');
  assert.equal(
    getDisplayIdtf({ systemIdtf: 'sun', mainIdtfs: { lang_ru: 'Солнце', lang_en: 'Sun' } }, 'lang_en'),
    'Sun',
  );
  assert.equal(getDisplayIdtf({ systemIdtf: 'sun', mainIdtfs: { lang_be: 'Сонца' } }), 'Сонца');
  assert.equal(getDisplayIdtf({ systemIdtf: 'sun', mainIdtfs: {} }), 'sun');

  assert.deepEqual(classifyLegacyIdtf(''), { systemIdtf: '', mainIdtfs: {} });
  assert.deepEqual(classifyLegacyIdtf('concept_asset'), { systemIdtf: 'concept_asset', mainIdtfs: {} });
  assert.deepEqual(classifyLegacyIdtf('Солнце'), { systemIdtf: '', mainIdtfs: { lang_ru: 'Солнце' } });
  assert.deepEqual(classifyLegacyIdtf('Solar system'), { systemIdtf: '', mainIdtfs: { lang_en: 'Solar system' } });
});

test('writeScs emits canonical multilingual nrel_main_idtf sorted deterministically and escapes special chars', () => {
  const doc = createDocument();
  createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_threat',
    mainIdtfs: {
      lang_be: 'Пагроза',
      lang_en: 'Threat * [1] \\',
      lang_ru: '*Угроза [1]*',
    },
  });

  const result = writeScs(doc);
  assert.deepEqual(result.warnings, []);
  assertValidScs(result.text);
  assert.equal(
    result.text,
    [
      'concept_threat',
      '  <- sc_node_class;',
      '  => nrel_main_idtf:',
      '    [\\*Угроза \\[1\\]\\*] (* <- lang_ru;; *);',
      '    [Threat \\* \\[1\\] \\\\] (* <- lang_en;; *);',
      '    [Пагроза] (* <- lang_be;; *);;',
      '',
    ].join('\n'),
  );
});

test('writeScs deduplicates explicit nrel_main_idtf triples against synthetic mainIdtfs', () => {
  const imported = readScs(
    `
    sc_node_class -> concept_sun;;
    concept_sun => nrel_main_idtf: [Солнце] (* <- lang_ru;; *);;
  `,
    { foldMainIdtf: false },
  );
  assert.deepEqual(imported.warnings, []);

  const sun = [...imported.document.elements.values()].find(
    (el) => el.kind === 'node' && el.systemIdtf === 'concept_sun',
  );
  assert.ok(sun);
  sun.mainIdtfs['lang_ru'] = 'Солнце';
  sun.mainIdtfs['lang_en'] = 'Sun';

  const result = writeScs(imported.document);
  assert.deepEqual(result.warnings, []);
  assertValidScs(result.text);
  assert.equal(
    (result.text.match(/\[Солнце\]/g) ?? []).length,
    1,
    'explicit nrel_main_idtf [Солнце] (* <- lang_ru;; *) must not be emitted twice',
  );
  assert.ok(result.text.includes('[Sun] (* <- lang_en;; *);'));
});

test('invalid systemIdtf, constancy prefix mismatch, and invalid lang tag warn cleanly with fallback', () => {
  const doc = createDocument();
  const varMismatch = createNode(doc, { scType: ScType.VarNode.value, systemIdtf: 'const_looking' });
  const badSys = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'bad idtf',
    mainIdtfs: { 'not valid lang': 'Текст' },
  });
  const badContour = createContour(doc, { points: SQUARE, systemIdtf: '_var_contour' });

  const result = writeScs(doc);
  assertValidScs(result.text);
  assert.match(
    result.warnings.join('\n'),
    new RegExp(`Node "${varMismatch.id}": idtf "const_looking" has a "_" prefix`),
  );
  assert.match(result.warnings.join('\n'), new RegExp(`Node "${badSys.id}": invalid language system identifier`));
  assert.match(
    result.warnings.join('\n'),
    new RegExp(`Node "${badSys.id}": idtf "bad idtf" is not a valid SCs system identifier`),
  );
  assert.match(
    result.warnings.join('\n'),
    new RegExp(`Contour "${badContour.id}": idtf "_var_contour" has a "_" prefix`),
  );
  assert.ok(result.text.includes('.._node_1 => nrel_main_idtf: [const_looking];;'));
  assert.ok(result.text.includes('=> nrel_main_idtf:\n  [Текст];\n  [bad idtf];;'));
  assert.ok(result.text.includes('..contour_1 => nrel_main_idtf: [_var_contour];;'));
});

test('attribute folding produces level-4 SCs, respects scope/incoming refs/meta, and groups predicates by subject', () => {
  const doc = createDocument();
  const subj = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'ticket_1' });
  const person = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'ivan' });
  const place = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'minsk' });
  const extraTarget = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'gate_a' });

  const rrelSubject = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_subject' });
  const rrelPassenger = createNode(doc, { scType: ScType.VarNode.value, systemIdtf: '_rrel_var' });
  const nrelDest = createNode(doc, { scType: ScType.ConstNodeNonRole.value, systemIdtf: 'nrel_dest' });
  const outerAttr = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_outer' });
  const metaOwner = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'meta_owner' });

  // Chained attributes (`rrel_subject:` + `_rrel_var::`) on one pair -> folds with NO @pair_N.
  const arcToPerson = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: subj.id, endId: person.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: rrelSubject.id, endId: arcToPerson.id });
  createPair(doc, { scType: ScType.VarPermPosArc.value, beginId: rrelPassenger.id, endId: arcToPerson.id });

  // Second predicate from `ticket_1` with folded `nrel_dest:` -> grouped under `ticket_1`.
  const edgeToPlace = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: subj.id, endId: place.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nrelDest.id, endId: edgeToPlace.id });

  // Named or meta-referenced attribute arc must NOT be folded away.
  const arcToGate = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: subj.id, endId: extraTarget.id });
  const namedAttrArc = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: nrelDest.id,
    endId: arcToGate.id,
    mainIdtfs: { lang_ru: 'метка дуги' },
  });
  assert.ok(namedAttrArc);

  // Contour with a cross-scope attribute arc (`outerAttr` is top-level, pair is inside contour) -> NOT folded.
  const box = createContour(doc, { points: SQUARE, systemIdtf: 'box_1' });
  const inA = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'in_a', parentId: box.id });
  const inB = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'in_b', parentId: box.id });
  const innerPair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: inA.id,
    endId: inB.id,
    parentId: box.id,
  });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: outerAttr.id, endId: innerPair.id });

  // Non-attribute pair-on-pair preserves @pair_N while folding its own attr inside (...).
  const metaEdge = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: metaOwner.id, endId: arcToGate.id });
  assert.ok(metaEdge);

  const resolved = resolveDocumentForScs(doc);
  assert.equal(resolved.pairs.get(arcToPerson.id)?.alias, undefined);
  assert.equal(resolved.pairs.get(edgeToPlace.id)?.alias, undefined);
  assert.ok(resolved.pairs.get(arcToGate.id)?.alias);
  assert.ok(resolved.pairs.get(innerPair.id)?.alias);

  const exported = writeScs(doc);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
  assert.ok(
    exported.text.includes('-> rrel_subject: _rrel_var:: ivan;'),
    `expected chained folded attrs in:\n${exported.text}`,
  );
  assert.ok(exported.text.includes('=> nrel_dest: minsk;;'), `expected grouped nrel_dest in:\n${exported.text}`);
  assert.ok(exported.text.includes('nrel_main_idtf: [метка дуги] (* <- lang_ru;; *);;'));
  assert.ok(exported.text.includes('rrel_outer -> @pair_3;;'), 'cross-scope attr must remain explicit');
});

test('BSUIR lab samples export cleanly without @pair_N attr clutter and round-trip with 0 warnings', () => {
  const dir = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
  for (const name of [
    'infosec_structural_specification.gwf',
    'infosec_set_theoretic_ontology.gwf',
    'kr_variant_100.gwf',
  ]) {
    const raw = readFileSync(`${dir}${name}`);
    const { document, warnings: readWarnings } = readGwf(new Uint8Array(raw));
    assert.deepEqual(readWarnings, [], name);

    const exported = writeScs(document);
    assert.deepEqual(exported.warnings, [], name);
    assertValidScs(exported.text);
    assert.doesNotMatch(exported.text, /@pair_\d+/, `${name}: lab GWF must export cleanly without @pair_N`);
    assert.match(exported.text, /\(\* <- lang_ru;; \*\)/, `${name}: Russian labels tagged with lang_ru`);

    const reimported = readScs(exported.text);
    assert.deepEqual(reimported.warnings, [], `${name}: reimport warnings`);
  }
});

test('SetSystemIdtfCommand, SetMainIdtfCommand, and cloneElement handle empty deletion, validation, coalescing, and undo/redo', () => {
  const doc = createDocument();
  const node = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_a',
    mainIdtfs: { lang_ru: 'Понятие А' },
  });
  const copy = cloneElement(node);
  copy.mainIdtfs['lang_ru'] = 'Изменено';
  assert.equal(node.mainIdtfs['lang_ru'], 'Понятие А');

  assert.throws(() => new SetMainIdtfCommand(node.id, 'bad lang', 'x'), /Invalid language system identifier/);

  const history = new CommandHistory(doc);
  history.execute(new SetSystemIdtfCommand(node.id, 'concept_b', 'sys'));
  history.execute(new SetSystemIdtfCommand(node.id, 'concept_c', 'sys'));
  assert.equal(node.systemIdtf, 'concept_c');
  assert.equal(history.undoCount, 1);

  history.execute(new SetMainIdtfCommand(node.id, 'lang_ru', '', 'ru'));
  assert.equal(Object.hasOwn(node.mainIdtfs, 'lang_ru'), false);
  assert.equal(history.undo(), true);
  assert.equal(node.mainIdtfs['lang_ru'], 'Понятие А');
  assert.equal(history.undo(), true);
  assert.equal(node.systemIdtf, 'concept_a');
  assert.equal(history.redo(), true);
  assert.equal(node.systemIdtf, 'concept_c');
});

test('humanized SCs export of infosec_kb.scs eliminates all ..node_N and ..set_N and preserves structure', () => {
  const dir = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
  const raw = readFileSync(`${dir}infosec_kb.scs`, 'utf8');
  const imported = readScs(raw);
  assert.deepEqual(imported.warnings, []);

  const exported = writeScs(imported.document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);

  assert.doesNotMatch(exported.text, /\.\.node_\d+/, 'zero synthetic ..node_N in infosec_kb.scs');
  assert.doesNotMatch(exported.text, /\.\.set_\d+/, 'zero synthetic ..set_N in infosec_kb.scs');
  assert.match(exported.text, /<= nrel_combination: \{\n/, 'inlined { ... } sets for combination');
  assert.match(exported.text, /=> nrel_definitional_domain: \.\.\.\n\s+\(\*/, 'inlined helper (* ... *)');
  assert.match(
    exported.text,
    /<- rrel_key_sc_element: definition_of_concept_threat\n\s+\(\*/,
    'Pass 4 preserves named definition_of_concept_threat (* ... *) helper',
  );
  assert.match(
    exported.text,
    /<= nrel_sc_text_translation: translation_of_definition_of_concept_threat\n\s+\(\*/,
    'Pass 4 nests named translation helper inside definition_of_concept_threat',
  );
  assert.match(
    exported.text,
    /<= nrel_using_constants: constants_of_definition_of_concept_threat\n\s+\(\*/,
    'Pass 4 nests named using_constants helper inside definition_of_concept_threat',
  );
  assert.match(
    exported.text,
    /<= nrel_subdividing: subdividing_of_concept_threat\n\s+\(\*/,
    'Pass 4 folds named subdividing_of_concept_threat (* ... *)',
  );
  assert.match(
    exported.text,
    /=> nrel_definitional_domain: definitional_domain_of_nrel_threatens\n\s+\(\*\n\s+<= nrel_combination: combination_of_domains_of_nrel_threatens\n\s+\(\*/,
    'Pass 4 nests named combination_of_domains_of_nrel_threatens inside definitional_domain_of_nrel_threatens',
  );
  assert.match(exported.text, /=> nrel_ip_address: \[10\.0\.0\.1\]/, 'inlined single-use literal sc-link');
  assert.equal(
    (exported.text.match(/concept_asset <- sc_node_class/g) ?? []).length +
      (exported.text.match(/concept_asset\n\s+<- sc_node_class;/g) ?? []).length,
    1,
    'concept_asset type declaration appears once globally, not repeated inside every contour',
  );

  const roundtrip = readScs(exported.text);
  assert.deepEqual(roundtrip.warnings, []);
  const reexported = writeScs(roundtrip.document);
  assert.deepEqual(reexported.warnings, []);
  assertValidScs(reexported.text);
  assert.doesNotMatch(reexported.text, /\.\.node_\d+/, 'zero synthetic ..node_N after re-export');
  assert.doesNotMatch(reexported.text, /\.\.set_\d+/, 'zero synthetic ..set_N after re-export');

  // Structural & semantic idempotency across scs -> scg -> scs -> scg -> scs.
  const lines2 = exported.text.split('\n').filter((line) => line.length > 0);
  const lines3 = reexported.text.split('\n').filter((line) => line.length > 0);
  assert.equal(lines3.length, lines2.length, 'stable non-empty line count across re-export');
  assert.deepEqual([...lines3].sort(), [...lines2].sort(), 'structurally idempotent SCs round-trip lines');
});

test('humanized SCs export merges duplicate legacy GWF constant nodes and handles inlining edge cases', () => {
  const dir = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
  const raw = readFileSync(`${dir}infosec_structural_specification.gwf`);
  const gwfDoc = readGwf(new Uint8Array(raw)).document;
  const gwfOut = writeScs(gwfDoc);
  assert.deepEqual(gwfOut.warnings, []);
  assertValidScs(gwfOut.text);
  // All 4 occurrences of "максимальный класс исследуемых объектов'" must merge into one sc-element.
  assert.equal(
    (gwfOut.text.match(/\[максимальный класс исследуемых объектов'\]/g) ?? []).length,
    1,
    'duplicate GWF role nodes merge into one canonical sc-element',
  );

  // Visual clones sharing systemIdtf within the same contour must merge without duplicate membership lists,
  // while distinct contours keep their own local nodes instead of merging across contour boundaries (C1).
  assert.match(
    gwfOut.text,
    /\.\.node_\d+\n\s+<- sc_node_class;\n\s+=> nrel_main_idtf: \[Программный актив\] \(\* <- lang_ru;; \*\);\n\s+->\n\s+Corporate_Web_Portal;\n\s+PostgreSQL_15;;/,
    'Corporate_Web_Portal appears once in Программный актив membership list inside ..contour_2',
  );
  assert.match(
    gwfOut.text,
    /\[Программа-вымогатель\] \(\* <- lang_ru;; \*\);\n\s+-> WannaCry_Ransomware;;/,
    'WannaCry_Ransomware appears once',
  );
  assert.match(
    gwfOut.text,
    /\[Аппаратный актив\] \(\* <- lang_ru;; \*\);\n\s+->\n\s+Cisco_Router_Core;\n\s+Main_DB_Server_01;;/,
    'Main_DB_Server_01 appears once in Аппаратный актив membership list inside ..contour_2',
  );
  assert.equal(
    (gwfOut.text.match(/^\s+WannaCry_Ransomware$/gm) ?? []).length,
    1,
    'WannaCry_Ransomware consolidates into a single subject statement in ..contour_2',
  );

  // Content-mirrored GWF links inline cleanly without redundant standalone declarations or nrel_main_idtf.
  assert.match(gwfOut.text, /=> \.\.node_\d+: \[CVE-2021-44228\]/);
  assert.match(gwfOut.text, /=> \.\.node_\d+: \[10\]/);
  assert.match(gwfOut.text, /=> \.\.node_\d+: \[192\.168\.10\.50\]/);
  assert.match(gwfOut.text, /=> \.\.node_\d+: \[10\.0\.0\.1\]/);
  assert.doesNotMatch(gwfOut.text, /=> nrel_main_idtf: \[CVE-2021-44228\]/);
  assert.doesNotMatch(gwfOut.text, /\b10 = \[10\];;/);
  assert.doesNotMatch(gwfOut.text, /192\.168\.10\.50 = \[192\.168\.10\.50\];;/);
  assert.doesNotMatch(gwfOut.text, /10\.0\.0\.1 = \[10\.0\.0\.1\];;/);

  // Inside contours, facts/skeleton appear before bare declarations separated by a blank line.
  const c1 = gwfOut.text.slice(gwfOut.text.indexOf('..contour_1 = [*'), gwfOut.text.indexOf('..contour_2 =>'));
  assert.ok(c1.indexOf('..node_2\n    -> ..node_19:') < c1.indexOf('..node_5\n    <- sc_node_role_relation;'));
  const c2 = gwfOut.text.slice(gwfOut.text.indexOf('..contour_2 = [*'));
  assert.ok(c2.indexOf('Cisco_Router_Core => ..node_') < c2.indexOf("=> nrel_main_idtf: [атакующий']"));

  const gwfRoundtrip = readScs(gwfOut.text);
  assert.deepEqual(gwfRoundtrip.warnings, []);
  assertValidScs(writeScs(gwfRoundtrip.document).text);

  // Edge cases: named sc-link, sc_link_class, multi-incoming link, and aliased pair guardrails.
  const doc = createDocument();
  const host = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'host' });
  const namedLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'web_ref',
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
  });
  const classLink = createNode(doc, {
    scType: ScType.ConstNodeLinkClass.value,
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'cls text' },
  });
  const sharedLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'shared' },
  });
  const aliasedTargetLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'in alias' },
  });

  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: namedLink.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: classLink.id });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: host.id, endId: sharedLink.id });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: namedLink.id, endId: sharedLink.id });
  const p = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: host.id, endId: aliasedTargetLink.id });
  createPair(doc, { scType: ScType.ConstCommonEdge.value, beginId: p.id, endId: host.id });

  const out = writeScs(doc);
  assert.deepEqual(out.warnings, []);
  assertValidScs(out.text);
  assert.ok(out.text.includes('web_ref = "https://ostis.net";;'), 'named link keeps standalone assignment');
  assert.ok(out.text.includes('<- sc_link_class;;'), 'sc_link_class is not inlined');
  assert.ok(out.text.includes('= [shared];;'), 'multi-incoming link is not inlined');
  assert.ok(
    out.text.includes('@pair_1 = (host => ..node_'),
    'aliased pair keeps atomic node id instead of inline [...]',
  );
});

test('kr_variant_100.gwf preserves pinned node identity referenced inside { ... } sets', () => {
  const dir = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
  const raw = readFileSync(`${dir}kr_variant_100.gwf`);
  const gwfDoc = readGwf(new Uint8Array(raw)).document;
  const exported = writeScs(gwfDoc);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);

  assert.match(exported.text, /\{\n[\s\S]*\.\.node_6;/, '..node_6 stays referenced inside inlined { ... } set');
  assert.match(
    exported.text,
    /\.\.node_6 => \.\.node_12: \.\.node_11;;/,
    'pinned ..node_6 is NOT collapsed into ... (* => ... *) and keeps its standalone predicate',
  );
  assert.doesNotMatch(exported.text, /\.\.\. \(\*[\s\S]*\.\.node_12/, 'no broken ... helper around ..node_12');

  const roundtrip = readScs(exported.text);
  assert.deepEqual(roundtrip.warnings, []);
});

test('sc-link drops redundant idtf matching content.data and keeps distinct idtfs', () => {
  const doc = createDocument();
  const host = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'host' });

  const mirroredMain = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    mainIdtfs: { lang_en: 'CVE-2021-44228', lang_ru: 'Уязвимость Log4Shell' },
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'CVE-2021-44228' },
  });
  const onlyMirroredMain = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    mainIdtfs: { lang_en: '10.0.0.1' },
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: '10.0.0.1' },
  });
  const mirroredSys = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: '10',
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: '10' },
  });
  const distinctSys = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'ip_link',
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: '192.168.1.1' },
  });

  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: mirroredMain.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: onlyMirroredMain.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: mirroredSys.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: host.id, endId: distinctSys.id });

  const out = writeScs(doc);
  assert.deepEqual(out.warnings, []);
  assertValidScs(out.text);

  assert.doesNotMatch(out.text, /=> nrel_main_idtf: \[CVE-2021-44228\]/);
  assert.match(out.text, /=> nrel_main_idtf: \[Уязвимость Log4Shell\] \(\* <- lang_ru;; \*\)/);
  assert.doesNotMatch(out.text, /=> nrel_main_idtf: \[10\.0\.0\.1\]/);
  assert.ok(out.text.includes('[10.0.0.1];'), 'link with only redundant mainIdtf inlines');
  assert.doesNotMatch(out.text, /\b10 = \[10\];;/);
  assert.ok(out.text.includes('[10];'), 'link with systemIdtf === content.data inlines');
  assert.ok(out.text.includes('ip_link = [192.168.1.1];;'), 'distinct systemIdtf link stays standalone');
});

test('resolveDocumentForScs deduplicates identical parallel pairs while protecting referenced and named pairs', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c' });

  // Unreferenced duplicates collapse to one edge.
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });

  // One unreferenced duplicate + one referenced by a non-folded meta-pair: referenced duplicate wins.
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: b.id, endId: c.id });
  const pRef = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: b.id, endId: c.id });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: pRef.id });

  // Two independently referenced duplicates are both preserved.
  const q1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: c.id, endId: a.id });
  const q2 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: c.id, endId: a.id });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: q1.id });
  createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: b.id, endId: q2.id });

  const out = writeScs(doc);
  assert.deepEqual(out.warnings, []);
  assertValidScs(out.text);
  assert.equal((out.text.match(/a -> b;;/g) ?? []).length, 1, 'unreferenced duplicate pair emitted once');
  assert.equal((out.text.match(/= \(b => c\);;/g) ?? []).length, 1, 'referenced duplicate wins over unreferenced');
  assert.equal((out.text.match(/= \(c => a\);;/g) ?? []).length, 2, 'two independently referenced pairs preserved');
});
