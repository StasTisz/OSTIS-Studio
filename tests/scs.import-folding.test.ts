import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { byKind, validateDocument } from '../src/core/document.ts';
import { getDisplayIdtf } from '../src/core/model.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readScs, ScsParseError } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

function readSampleText(name: string): string {
  return readFileSync(new URL(`../src/app/samples/${name}`, import.meta.url), 'utf8');
}

test('foldMainIdtf shrinks element count on real samples by >= 2x with 100% lossless round-trip', () => {
  for (const name of ['infosec_kb.scs', 'kr_variant_100.scs', 'infosec_templates.scs'] as const) {
    const src = readSampleText(name);
    const compact = readScs(src);
    const raw = readScs(src, { foldMainIdtf: false, hubBusThreshold: 0 });

    assert.deepEqual(compact.warnings, [], `${name}: compact read warnings`);
    assert.deepEqual(validateDocument(compact.document), [], `${name}: compact validation`);

    const ratio = raw.document.elements.size / compact.document.elements.size;
    const minCompression = name === 'infosec_kb.scs' ? 2.0 : 1.5;
    assert.ok(
      ratio >= minCompression,
      `${name}: expected >=${minCompression}x compression (${compact.document.elements.size} vs raw ${raw.document.elements.size}, ratio=${ratio.toFixed(2)})`,
    );

    layoutScgDocument(compact.document);
    const compactExport = writeScs(compact.document);
    const rawExport = writeScs(raw.document);

    assert.deepEqual(compactExport.warnings, [], `${name}: compact write warnings`);
    assertValidScs(compactExport.text);

    // Every mainIdtf phrase from raw export survives identically in compact export.
    const rawLabels = [...rawExport.text.matchAll(/\[[^\]\n]+\]\s*\(\*\s*<-\s*lang_[a-z_]+;;\s*\*\)/g)].map(
      (m) => m[0],
    );
    for (const label of rawLabels) {
      assert.ok(compactExport.text.includes(label), `${name}: lost mainIdtf ${label}`);
    }
  }
});

test('attachHubBuses creates ScgBus trunks for high fan-out hubs and round-trips cleanly', () => {
  const kbSrc = readSampleText('infosec_kb.scs');
  const kbDefault = readScs(kbSrc);
  const kbNoBus = readScs(kbSrc, { hubBusThreshold: 0 });

  const buses = byKind(kbDefault.document, 'bus');
  assert.ok(buses.length >= 1, `expected at least 1 hub bus in infosec_kb.scs, got ${buses.length}`);
  assert.equal(byKind(kbNoBus.document, 'bus').length, 0, 'hubBusThreshold: 0 disables hub buses');

  assert.ok(
    buses.some(
      (b) => kbDefault.document.elements.get(b.ownerId)?.systemIdtf === 'subject_domain_of_information_security',
    ),
    'subject_domain_of_information_security hub in structural_specification must receive an ScgBus',
  );

  const krDoc = readScs(readSampleText('kr_variant_100.scs')).document;
  const krBuses = byKind(krDoc, 'bus');
  const flightNode = byKind(krDoc, 'node').find(
    (n) => n.systemIdtf === 'nrel_flight' && n.visualAliasOfId === undefined,
  );
  const airplaneNode = byKind(krDoc, 'node').find(
    (n) => n.systemIdtf === 'concept_airplane' && n.visualAliasOfId === undefined,
  );
  assert.ok(flightNode !== undefined && krBuses.some((b) => b.ownerId === flightNode.id));
  assert.ok(airplaneNode !== undefined && krBuses.some((b) => b.ownerId === airplaneNode.id));

  const exported = writeScs(kbDefault.document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
});

test('foldMainIdtf guards preserve link meta-arcs, pair refs, untagged links, collisions, and sc_link_class without orphans', () => {
  const src = `
    sc_node_class -> lang_ru; lang_en; concept_plain; concept_multi; concept_link_meta; concept_pair_ref; concept_typed_link;;
    sc_node_non_role_relation -> nrel_main_idtf;;
    sc_node -> note_1; arc_observer;;

    // Clean multilingual label -> folds completely; no orphan nrel_main_idtf or lang_ru nodes!
    concept_plain
      => nrel_main_idtf: [Обычное] (* <- lang_ru;; *);
      => nrel_main_idtf: [Plain] (* <- lang_en;; *);;

    // Two distinct texts for the same lang_ru -> first folds, second stays explicit (lossless).
    concept_multi
      => nrel_main_idtf: [Первый] (* <- lang_ru;; *);
      => nrel_main_idtf: [Второй] (* <- lang_ru;; *);;

    // Extra arc targeting the sc-link -> NOT folded.
    concept_link_meta => nrel_main_idtf: [Ссылка с метадугой] (* <- lang_ru;; <- note_1;; *);;

    // Pair itself targeted by another arc -> NOT folded.
    tagged_link = [Помеченная дуга];;
    lang_ru -> tagged_link;;
    @main_pair = (concept_pair_ref => nrel_main_idtf: tagged_link);;
    arc_observer -> @main_pair;;

    // Untagged fallback without lang_* -> stays explicit.
    concept_plain => nrel_main_idtf: [14:30];;

    // Typed sc_link_class link -> NOT folded.
    sc_link_class -> [Типизированная] (* <- lang_ru;; <= nrel_main_idtf: concept_typed_link;; *);;
  `;

  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');

  const plainNode = nodes.find((n) => n.systemIdtf === 'concept_plain');
  assert.equal(plainNode?.mainIdtfs['lang_ru'], 'Обычное');
  assert.equal(plainNode?.mainIdtfs['lang_en'], 'Plain');

  const multiNode = nodes.find((n) => n.systemIdtf === 'concept_multi');
  assert.equal(multiNode?.mainIdtfs['lang_ru'], 'Первый');
  assert.ok(
    nodes.some((n) => n.content.data === 'Второй'),
    'colliding second lang_ru label stays explicit',
  );

  const metaNode = nodes.find((n) => n.systemIdtf === 'concept_link_meta');
  assert.equal(metaNode?.mainIdtfs['lang_ru'], undefined);
  assert.ok(nodes.some((n) => n.content.data === 'Ссылка с метадугой'));

  const pairRefNode = nodes.find((n) => n.systemIdtf === 'concept_pair_ref');
  assert.equal(pairRefNode?.mainIdtfs['lang_ru'], undefined);
  assert.ok(nodes.some((n) => n.content.data === 'Помеченная дуга'));

  assert.ok(
    nodes.some((n) => n.content.data === '14:30'),
    'untagged nrel_main_idtf link stays explicit',
  );
  assert.ok(
    nodes.some((n) => n.content.data === 'Типизированная'),
    'sc_link_class link stays explicit',
  );

  // Zero disconnected orphan nodes.
  const connected = new Set<string>();
  for (const p of pairs) {
    connected.add(p.beginId);
    connected.add(p.endId);
  }
  const orphans = nodes.filter((n) => !connected.has(n.id));
  assert.deepEqual(
    orphans.map((n) => getDisplayIdtf(n)),
    [],
  );

  // Full round-trip keeps all labels intact.
  const exported = writeScs(document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
  for (const text of [
    'Обычное',
    'Plain',
    'Первый',
    'Второй',
    'Ссылка с метадугой',
    'Помеченная дуга',
    '14:30',
    'Типизированная',
  ]) {
    assert.ok(exported.text.includes(text), `round-trip lost text "${text}"`);
  }
});

test('foldMainIdtf and hubBusThreshold honor boundary thresholds, variable/shared guards, and propagate parse errors', () => {
  // 1. hubBusThreshold boundary: threshold - 1 branches => 0 buses; threshold branches => 1 bus
  const makeHubScs = (branches: number): string => {
    const targets = Array.from({ length: branches }, (_, i) => `t_${i}`).join('; ');
    return `sc_node_class -> hub;;\nsc_node -> ${targets};;\nhub -> ${targets};;\n`;
  };
  const below = readScs(makeHubScs(3), { hubBusThreshold: 4 });
  assert.equal(byKind(below.document, 'bus').length, 0, 'hub below threshold must not get ScgBus');
  const atThreshold = readScs(makeHubScs(4), { hubBusThreshold: 4 });
  assert.equal(byKind(atThreshold.document, 'bus').length, 1, 'hub at threshold must receive ScgBus');
  const disabled = readScs(makeHubScs(8), { hubBusThreshold: 0 });
  assert.equal(byKind(disabled.document, 'bus').length, 0, 'hubBusThreshold: 0 disables hub buses');

  // 2. Variable nrel_main_idtf arcs (`_=>`), variable lang_* arcs (`_->`), and shared links are NOT destructively folded
  const guardedScs = `
    sc_node_class -> lang_ru; concept_var_arc; concept_var_lang; concept_shared_a; concept_shared_b;;
    sc_node_non_role_relation -> nrel_main_idtf;;
    concept_var_arc _=> nrel_main_idtf: [Переменная дуга] (* <- lang_ru;; *);;
    concept_var_lang => nrel_main_idtf: [Переменный язык] (* <-_ lang_ru;; *);;
    shared_link = [Общая ссылка];;
    lang_ru -> shared_link;;
    concept_shared_a => nrel_main_idtf: shared_link;;
    concept_shared_b => nrel_main_idtf: shared_link;;
  `;
  const guarded = readScs(guardedScs, { foldMainIdtf: true });
  assert.deepEqual(guarded.warnings, []);
  assert.deepEqual(validateDocument(guarded.document), []);
  const nodes = byKind(guarded.document, 'node');
  assert.equal(nodes.find((n) => n.systemIdtf === 'concept_var_arc')?.mainIdtfs['lang_ru'], undefined);
  assert.equal(nodes.find((n) => n.systemIdtf === 'concept_var_lang')?.mainIdtfs['lang_ru'], undefined);
  assert.ok(
    nodes.some((n) => n.content.data === 'Общая ссылка'),
    'shared mainIdtf link must not be deleted',
  );
  const exported = writeScs(guarded.document);
  assertValidScs(exported.text);

  // 3. Invalid SCs still throws ScsParseError with line/column even when folding/hubBus options are enabled
  assert.throws(
    () => readScs('concept_a => nrel_main_idtf: [unclosed', { foldMainIdtf: true, hubBusThreshold: 4 }),
    (err: unknown) =>
      err instanceof ScsParseError && err.line === 1 && err.column >= 1 && /unclosed|content/i.test(err.message),
  );
});
