import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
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
