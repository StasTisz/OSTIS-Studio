import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, validateDocument } from '../src/core/document.ts';
import { CANONICAL_PAIR_TYPES_010, ScType, decomposeConnectorScType } from '../src/core/types.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const APP_SAMPLES_DIR = fileURLToPath(new URL('../src/app/samples/', import.meta.url));

const EXPECTED_FILES = [
  'scg_alphabet_010.gwf',
  'search_template.scs',
  'solar_system.gwf',
  'subject_domain_astronomy.scs',
  'university_bsuir.scs',
];

test('all built-in app samples load cleanly, validate, lay out, and export to OSTIS 0.10 SCs with zero warnings', () => {
  const actualFiles = readdirSync(APP_SAMPLES_DIR).sort();
  assert.deepEqual(actualFiles, EXPECTED_FILES);

  for (const name of actualFiles) {
    const raw = readFileSync(APP_SAMPLES_DIR + name);
    const loaded = name.endsWith('.gwf') ? readGwf(new Uint8Array(raw)) : readScs(raw.toString('utf8'));

    assert.deepEqual(loaded.warnings, [], `${name}: import warnings`);
    assert.deepEqual(validateDocument(loaded.document), [], `${name}: validation errors`);

    if (name.endsWith('.scs')) {
      layoutScgDocument(loaded.document);
    }

    const exported = writeScs(loaded.document);
    assert.deepEqual(exported.warnings, [], `${name}: SCs export warnings`);
    assertValidScs(exported.text);
  }
});

test('solar_system.gwf uses canonical OSTIS 0.10 types and keeps satellites out of concept_planet', () => {
  const raw = readFileSync(`${APP_SAMPLES_DIR}solar_system.gwf`);
  const { document } = readGwf(new Uint8Array(raw));
  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');
  const buses = byKind(document, 'bus');

  const byIdtf = new Map(nodes.filter((n) => n.idtf.length > 0).map((n) => [n.idtf, n]));

  for (const bodyName of ['sun', 'mercury', 'venus', 'earth', 'mars', 'moon', 'phobos', 'deimos']) {
    const node = byIdtf.get(bodyName);
    assert.equal(
      node?.scType,
      ScType.ConstNode.value,
      `${bodyName} must be an ordinary sc_node, not sc_node_superclass`,
    );
  }

  for (const className of ['concept_celestial_body', 'concept_star', 'concept_planet', 'concept_natural_satellite']) {
    assert.equal(byIdtf.get(className)?.scType, ScType.ConstNodeClass.value);
  }
  assert.equal(byIdtf.get('solar_system')?.scType, ScType.ConstNodeStructure.value);

  const planetBusIds = new Set(buses.filter((b) => b.ownerId === byIdtf.get('concept_planet')?.id).map((b) => b.id));
  planetBusIds.add(byIdtf.get('concept_planet')!.id);
  const planetMemberIds = new Set(pairs.filter((p) => planetBusIds.has(p.beginId)).map((p) => p.endId));

  for (const satName of ['moon', 'phobos', 'deimos']) {
    assert.equal(planetMemberIds.has(byIdtf.get(satName)!.id), false, `${satName} must not belong to concept_planet`);
  }
});

test('scg_alphabet_010.gwf covers all canonical 0.10 node and connector types without legacy fuz/temp', () => {
  const raw = readFileSync(`${APP_SAMPLES_DIR}scg_alphabet_010.gwf`);
  const { document } = readGwf(new Uint8Array(raw));
  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');

  const expectedCanonicalNodes = [
    ScType.ConstNode.value,
    ScType.ConstNodeTuple.value,
    ScType.ConstNodeStructure.value,
    ScType.ConstNodeRole.value,
    ScType.ConstNodeNonRole.value,
    ScType.ConstNodeClass.value,
    ScType.ConstNodeSuperclass.value,
    ScType.VarNode.value,
    ScType.VarNodeTuple.value,
    ScType.VarNodeStructure.value,
    ScType.VarNodeRole.value,
    ScType.VarNodeNonRole.value,
    ScType.VarNodeClass.value,
    ScType.VarNodeSuperclass.value,
  ];
  for (const scType of expectedCanonicalNodes) {
    assert.ok(
      nodes.some((n) => n.scType === scType),
      `missing canonical node 0x${scType.toString(16)}`,
    );
  }

  const gwfRepresentablePairs = CANONICAL_PAIR_TYPES_010.filter(
    (scType) => decomposeConnectorScType(scType).actuality === 'unspecified',
  );
  for (const scType of gwfRepresentablePairs) {
    assert.ok(
      pairs.some((p) => p.scType === scType),
      `missing canonical pair 0x${scType.toString(16)}`,
    );
  }
});

test('readScs does not spawn disconnected orphan nodes for declared cloned attributes or language tags', () => {
  const src = `
    sc_node_class -> concept_a; lang_ru;;
    sc_node_non_role_relation -> nrel_main_idtf;;
    sc_node_role_relation -> rrel_item;;

    concept_a
      => nrel_main_idtf: [Объект A] (* <- lang_ru;; *);
      => nrel_main_idtf: [Object A] (* <- lang_ru;; *);
      -> rrel_item: item_1;
      -> rrel_item: item_2;;
  `;
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);

  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');
  const connected = new Set<string>();
  for (const p of pairs) {
    connected.add(p.beginId);
    connected.add(p.endId);
  }

  const orphans = nodes.filter((n) => !connected.has(n.id));
  assert.deepEqual(
    orphans.map((n) => n.idtf),
    [],
  );
});
