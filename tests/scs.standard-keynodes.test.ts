import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import {
  STANDARD_KEYNODE_SYSTEM_IDS,
  collectDrawnMainIdtfs,
  collectMappedStandardKeynodes,
  lookupStandardKeynode,
} from '../src/serialization/scs/standardKeynodes.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

function loadAppSampleGwf(fileName: string) {
  const dir = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
  return readGwf(new Uint8Array(readFileSync(`${dir}${fileName}`))).document;
}

test('writeScs with mapStandardKeynodes maps OSTIS standard nodes and merges drawn main_idtf on kr_variant_100.gwf', () => {
  const doc = loadAppSampleGwf('kr_variant_100.gwf');

  // Default mode remains unchanged (still emits raw Russian labels without keynode substitution).
  const raw = writeScs(doc);
  assert.match(raw.text, /\[основной sc-идентификатор\\\*\]/);

  const mapped = writeScs(doc, { mapStandardKeynodes: true });
  assert.deepEqual(mapped.warnings, []);
  assertValidScs(mapped.text);

  for (const keynode of [
    'nrel_inclusion',
    'nrel_subdividing',
    'rrel_example',
    'nrel_first_domain',
    'nrel_second_domain',
  ]) {
    assert.ok(mapped.text.includes(keynode), `expected canonical keynode "${keynode}"`);
  }

  // Merged Task 1 (idtf) and Task 2 (drawn nrel_main_idtf) nodes for "рейс*" and "самолёт":
  assert.equal((mapped.text.match(/=> nrel_main_idtf: \[рейс\\\*\]/g) ?? []).length, 1, 'рейс* merged once');
  assert.equal((mapped.text.match(/=> nrel_main_idtf: \[самолёт\]/g) ?? []).length, 1, 'самолёт merged once');

  // Zero boilerplate declarations for mapped standard keynodes:
  assert.doesNotMatch(mapped.text, /nrel_main_idtf => nrel_main_idtf:/);
  assert.doesNotMatch(mapped.text, /\blang_ru <- sc_node_class;;/);

  const roundtrip = readScs(mapped.text);
  assert.deepEqual(roundtrip.warnings, []);
  assertValidScs(writeScs(roundtrip.document).text);
});

test('writeScs with mapStandardKeynodes cleans up infosec GWF subject domains and ontologies', () => {
  for (const fileName of ['infosec_structural_specification.gwf', 'infosec_set_theoretic_ontology.gwf']) {
    const doc = loadAppSampleGwf(fileName);
    const mapped = writeScs(doc, { mapStandardKeynodes: true });
    assert.deepEqual(mapped.warnings, [], `${fileName}: warnings`);
    assertValidScs(mapped.text);
    const roundtrip = readScs(mapped.text);
    assert.deepEqual(roundtrip.warnings, [], `${fileName}: roundtrip warnings`);
    assertValidScs(writeScs(roundtrip.document).text);
  }

  const structOut = writeScs(loadAppSampleGwf('infosec_structural_specification.gwf'), {
    mapStandardKeynodes: true,
  }).text;
  assert.ok(structOut.includes('subject_domain'));
  assert.ok(!structOut.includes('concept_subject_domain'));
  assert.ok(structOut.includes('nrel_ontology'));
  assert.ok(structOut.includes('rrel_maximum_studied_object_class'));
  assert.ok(structOut.includes('rrel_explored_relation'));

  const ontoOut = writeScs(loadAppSampleGwf('infosec_set_theoretic_ontology.gwf'), { mapStandardKeynodes: true }).text;
  assert.ok(ontoOut.includes('nrel_subdividing'));
  assert.ok(ontoOut.includes('nrel_inclusion'));
  assert.ok(ontoOut.includes('nrel_definitional_domain'));
});

test('lookupStandardKeynode handles normalization, semantic compatibility, and rejects invalid/non-const/link/prototype inputs', () => {
  const emptyContent = { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' } as const;

  assert.ok(STANDARD_KEYNODE_SYSTEM_IDS.includes('lang_ru'));
  assert.ok(STANDARD_KEYNODE_SYSTEM_IDS.includes('nrel_main_idtf'));
  assert.ok(STANDARD_KEYNODE_SYSTEM_IDS.includes('rrel_maximum_studied_object_class'));

  // Positive: RU/EN labels, whitespace & case normalization, general or exact semantic match
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeClass.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: '  Русский   ЯЗЫК  ' },
      content: emptyContent,
    }),
    'lang_ru',
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNode.value,
      systemIdtf: '',
      mainIdtfs: { lang_en: 'English Language' },
      content: emptyContent,
    }),
    'lang_en',
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeNonRole.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'включение*' },
      content: emptyContent,
    }),
    'nrel_inclusion',
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeRole.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: "пример'" },
      content: emptyContent,
    }),
    'rrel_example',
  );

  // Negative: non-const (VarNode / unspecified Node) must return undefined
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.VarNodeClass.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'Русский язык' },
      content: emptyContent,
    }),
    undefined,
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.Node.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'Русский язык' },
      content: emptyContent,
    }),
    undefined,
  );

  // Negative: existing systemIdtf or non-empty content (sc-link) must NOT be remapped
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeClass.value,
      systemIdtf: 'custom_ru',
      mainIdtfs: { lang_ru: 'Русский язык' },
      content: emptyContent,
    }),
    undefined,
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeLink.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'Русский язык' },
      content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Русский язык' },
    }),
    undefined,
  );

  // Negative: incompatible semantic subtype (`role` vs `non_role`, `class` vs `role`)
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeRole.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'включение*' },
      content: emptyContent,
    }),
    undefined,
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeClass.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: "пример'" },
      content: emptyContent,
    }),
    undefined,
  );

  // Negative: unknown label, unsupported lang key, and Object.prototype property names
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeClass.value,
      systemIdtf: '',
      mainIdtfs: { lang_ru: 'Неизвестное понятие' },
      content: emptyContent,
    }),
    undefined,
  );
  assert.equal(
    lookupStandardKeynode({
      scType: ScType.ConstNodeClass.value,
      systemIdtf: '',
      mainIdtfs: { lang_de: 'Русский язык' },
      content: emptyContent,
    }),
    undefined,
  );
  for (const protoKey of ['toString', 'constructor', '__proto__']) {
    assert.equal(
      lookupStandardKeynode({
        scType: ScType.ConstNode.value,
        systemIdtf: '',
        mainIdtfs: { lang_en: protoKey },
        content: emptyContent,
      }),
      undefined,
    );
  }
});

test('collectMappedStandardKeynodes and collectDrawnMainIdtfs extract drawn labels and skip var/named/empty subjects', () => {
  const doc = createDocument();
  const nrelMain = createNode(doc, {
    scType: ScType.ConstNodeNonRole.value,
    mainIdtfs: { lang_ru: 'основной sc-идентификатор*' },
  });
  const langEn = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    mainIdtfs: { lang_en: 'English language' },
  });
  const anonSubj = createNode(doc, { scType: ScType.ConstNodeClass.value });
  const namedSubj = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'already_named' });
  const varSubj = createNode(doc, { scType: ScType.VarNodeClass.value });

  const ruLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Самолёт' },
  });
  const enLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Airplane' },
  });
  const namedLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Named' },
  });
  const varLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Var' },
  });

  // Explicit lang_en arc on enLink; ruLink relies on Cyrillic heuristic fallback
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: langEn.id, endId: enLink.id });

  for (const [subj, link] of [
    [anonSubj, ruLink],
    [anonSubj, enLink],
    [namedSubj, namedLink],
    [varSubj, varLink],
  ] as const) {
    const commonArc = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: subj.id, endId: link.id });
    createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nrelMain.id, endId: commonArc.id });
  }

  const mapped = collectMappedStandardKeynodes(doc);
  assert.equal(mapped.get(nrelMain.id), 'nrel_main_idtf');
  assert.equal(mapped.get(langEn.id), 'lang_en');

  const drawn = collectDrawnMainIdtfs(doc, mapped);
  assert.deepEqual(drawn.get(anonSubj.id), { lang_ru: 'Самолёт', lang_en: 'Airplane' });
  assert.equal(drawn.has(namedSubj.id), false, 'subjects with explicit systemIdtf must be skipped');
  assert.equal(drawn.has(varSubj.id), false, 'variable subjects must be skipped');
});
