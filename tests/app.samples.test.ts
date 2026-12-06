import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { byKind, validateDocument } from '../src/core/document.ts';
import { getDisplayIdtf } from '../src/core/model.ts';
import { buildSceneGeometry } from '../src/rendering/geometry.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const APP_SAMPLES_DIR = fileURLToPath(new URL('../src/app/samples/', import.meta.url));

const EXPECTED_FILES = [
  'infosec_kb.scs',
  'infosec_set_theoretic_ontology.gwf',
  'infosec_structural_specification.gwf',
  'infosec_templates.scs',
  'kr_variant_100.gwf',
  'kr_variant_100.scs',
  'kr_variant_100_en.scs',
  'kr_variant_100_syntax_error.scs',
];

test('all built-in app samples load cleanly, validate, lay out, and export to OSTIS 0.10 SCs with zero warnings', () => {
  const actualFiles = readdirSync(APP_SAMPLES_DIR).sort();
  assert.deepEqual(actualFiles, EXPECTED_FILES);

  for (const name of actualFiles) {
    if (name === 'kr_variant_100_syntax_error.scs') continue;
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

test('kr_variant_100.gwf reproduces the reference КР (two buses, reversed inclusion arcs, dual passenger roles)', () => {
  const raw = readFileSync(`${APP_SAMPLES_DIR}kr_variant_100.gwf`);
  const { document, warnings } = readGwf(new Uint8Array(raw));
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');
  const buses = byKind(document, 'bus');
  assert.equal(buses.length, 2, 'must have two vertical buses (самолёт and рейс*)');

  // Both buses receive a reversed `<= включение*` arc (bus is endId).
  for (const bus of buses) {
    assert.ok(
      pairs.some((p) => p.endId === bus.id),
      `bus "${bus.id}" must have an incoming включение* pair`,
    );
  }

  // Dual role attributes (`субъект'` and `пассажир'`) target the same ticket -> Иван Петров arc.
  const subjectNode = nodes.find((n) => n.mainIdtfs['lang_ru'] === "субъект'");
  const passengerNode = nodes.find((n) => n.mainIdtfs['lang_ru'] === "пассажир'");
  const ivanNode = nodes.find((n) => n.mainIdtfs['lang_ru'] === 'Иван Петров');
  assert.ok(subjectNode && passengerNode && ivanNode);

  const ivanArc = pairs.find(
    (p) =>
      p.endId === ivanNode.id &&
      (() => {
        const begin = nodes.find((n) => n.id === p.beginId);
        return begin !== undefined && getDisplayIdtf(begin) === '';
      })(),
  );
  assert.ok(ivanArc, 'ticket -> Иван Петров arc must exist');
  assert.ok(pairs.some((p) => p.beginId === subjectNode.id && p.endId === ivanArc.id));
  assert.ok(pairs.some((p) => p.beginId === passengerNode.id && p.endId === ivanArc.id));

  const exported = writeScs(document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
});

test('kr_variant_100.scs parses with zero orphans, dual rrel_subject/rrel_passenger attributes, and clean layout', () => {
  const src = readFileSync(`${APP_SAMPLES_DIR}kr_variant_100.scs`, 'utf8');
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  layoutScgDocument(document);
  const geom = buildSceneGeometry(document);
  assert.ok(geom.bounds !== null);
  assert.ok(Number.isFinite(geom.bounds.minX) && Number.isFinite(geom.bounds.maxX));
  assert.ok(Number.isFinite(geom.bounds.minY) && Number.isFinite(geom.bounds.maxY));

  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');
  const connected = new Set<string>();
  for (const p of pairs) {
    connected.add(p.beginId);
    connected.add(p.endId);
  }
  for (const b of byKind(document, 'bus')) connected.add(b.ownerId);
  const orphans = nodes.filter((n) => !connected.has(n.id));
  assert.deepEqual(
    orphans.map((n) => getDisplayIdtf(n)),
    [],
  );

  // Dual role attributes on ..ticket_ba100 -> rrel_subject: rrel_passenger: ivan_petrov;;
  const ivan = nodes.find((n) => n.systemIdtf === 'ivan_petrov');
  assert.ok(ivan);
  const ticketToIvan = pairs.find(
    (p) => p.endId === ivan.id && nodes.find((n) => n.id === p.beginId)?.systemIdtf === '..ticket_ba100',
  );
  assert.ok(ticketToIvan);
  const attrBeginIds = new Set(pairs.filter((p) => p.endId === ticketToIvan.id).map((p) => p.beginId));
  const attrNames = new Set(nodes.filter((n) => attrBeginIds.has(n.id)).map((n) => n.systemIdtf));
  assert.ok(attrNames.has('rrel_subject'));
  assert.ok(attrNames.has('rrel_passenger'));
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
  for (const b of byKind(document, 'bus')) connected.add(b.ownerId);

  const orphans = nodes.filter((n) => !connected.has(n.id));
  assert.deepEqual(
    orphans.map((n) => getDisplayIdtf(n)),
    [],
  );
});

test('infosec_kb.scs layout places all nrel_main_idtf attributes cleanly without stranding nodes at (0, 0)', () => {
  const src = readFileSync(`${APP_SAMPLES_DIR}infosec_kb.scs`, 'utf8');
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);

  layoutScgDocument(document);
  const stranded = byKind(document, 'node').filter((n) => n.pos.x === 0 && n.pos.y === 0);
  assert.deepEqual(
    stranded.map((n) => getDisplayIdtf(n)),
    [],
  );
});

test('kr_variant_100_en.scs uses pure English identifiers/labels, restores exact GWF SCg layout, and passes SCs round-trip with zero orphans', () => {
  const src = readFileSync(`${APP_SAMPLES_DIR}kr_variant_100_en.scs`, 'utf8');
  assert.doesNotMatch(src, /[\u0400-\u04FF]/, 'English sample must not contain Cyrillic characters');
  assert.ok(src.includes('lang_en'), 'English sample must tag labels with lang_en');

  const gwf = readGwf(new Uint8Array(readFileSync(`${APP_SAMPLES_DIR}kr_variant_100.gwf`))).document;
  const gwfNodes = byKind(gwf, 'node');
  const gwfBuses = byKind(gwf, 'bus');

  const { document, warnings, hasLayout, layoutRestoredIds } = readScs(src);
  assert.equal(hasLayout, true, 'English sample must restore embedded @ostis-studio-layout:v1');
  assert.deepEqual(warnings, []);
  assert.deepEqual(validateDocument(document), []);

  layoutScgDocument(document, { pinnedIds: layoutRestoredIds });
  const nodes = byKind(document, 'node');
  const pairs = byKind(document, 'pair');
  const buses = byKind(document, 'bus');
  assert.equal(nodes.length, gwfNodes.length);
  assert.equal(buses.length, gwfBuses.length);
  assert.deepEqual(
    buses.map((b) => b.points),
    gwfBuses.map((b) => b.points),
  );

  const gwfPosSet = new Set(gwfNodes.map((n) => `${n.pos.x},${n.pos.y}`));
  const scsPosSet = new Set(nodes.map((n) => `${n.pos.x},${n.pos.y}`));
  assert.deepEqual(scsPosSet, gwfPosSet);

  const connected = new Set<string>();
  for (const p of pairs) {
    connected.add(p.beginId);
    connected.add(p.endId);
  }
  for (const b of buses) connected.add(b.ownerId);
  assert.deepEqual(
    nodes.filter((n) => !connected.has(n.id)).map((n) => getDisplayIdtf(n)),
    [],
  );

  const exported = writeScs(document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
});

test('kr_variant_100_syntax_error.scs triggers ScsParseError and fails validation intentionally', () => {
  const src = readFileSync(`${APP_SAMPLES_DIR}kr_variant_100_syntax_error.scs`, 'utf8');
  assert.throws(
    () => readScs(src),
    (err: unknown) => err instanceof ScsParseError && /Expected ";;"/.test(err.message),
  );
  assert.throws(() => assertValidScs(src));
});
