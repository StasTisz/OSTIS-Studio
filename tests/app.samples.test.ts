import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILTIN_SAMPLE_CATALOG, attachSampleUrls, fetchSampleBytes } from '../src/app/sampleCatalog.ts';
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

test('BUILTIN_SAMPLE_CATALOG matches src/app/samples/* 1:1 and all valid samples are non-empty and SCs-idempotent', () => {
  const actualFiles = readdirSync(APP_SAMPLES_DIR).sort();
  const catalogFiles = BUILTIN_SAMPLE_CATALOG.map((s) => s.fileName).sort();
  assert.deepEqual(catalogFiles, actualFiles);

  // Unique IDs, non-empty labels, and format matching file extension
  const ids = new Set(BUILTIN_SAMPLE_CATALOG.map((s) => s.id));
  assert.equal(ids.size, BUILTIN_SAMPLE_CATALOG.length);
  for (const entry of BUILTIN_SAMPLE_CATALOG) {
    assert.ok(entry.label.trim().length > 0, `${entry.id}: label must be non-empty`);
    assert.ok(entry.fileName.endsWith(`.${entry.format}`), `${entry.id}: extension must match format ${entry.format}`);
  }

  for (const name of actualFiles) {
    if (name === 'kr_variant_100_syntax_error.scs') continue;
    const raw = readFileSync(APP_SAMPLES_DIR + name);
    const loaded = name.endsWith('.gwf') ? readGwf(new Uint8Array(raw)) : readScs(raw.toString('utf8'));

    assert.deepEqual(loaded.warnings, [], `${name}: import warnings`);
    assert.deepEqual(validateDocument(loaded.document), [], `${name}: validation errors`);
    assert.ok(byKind(loaded.document, 'node').length > 0, `${name}: must contain nodes`);
    assert.ok(byKind(loaded.document, 'pair').length > 0, `${name}: must contain pairs`);

    if (name.endsWith('.scs')) {
      layoutScgDocument(loaded.document);
    }

    const exported1 = writeScs(loaded.document);
    assert.deepEqual(exported1.warnings, [], `${name}: SCs export warnings`);
    assertValidScs(exported1.text);

    // Strict SCs idempotency: readScs(s1) -> writeScs === s1
    const reread = readScs(exported1.text);
    assert.deepEqual(reread.warnings, [], `${name}: reread warnings`);
    const exported2 = writeScs(reread.document);
    assert.deepEqual(exported2.warnings, [], `${name}: second SCs export warnings`);
    assert.equal(exported2.text, exported1.text, `${name}: SCs round-trip must be strictly idempotent`);
  }
});

test('attachSampleUrls and fetchSampleBytes handle 200 OK, 404 HTTP error, network failure, and missing asset URLs', async () => {
  const urlMap = Object.fromEntries(BUILTIN_SAMPLE_CATALOG.map((s) => [s.fileName, `/assets/${s.fileName}`]));
  const bound = attachSampleUrls(BUILTIN_SAMPLE_CATALOG, urlMap);
  assert.equal(bound.length, BUILTIN_SAMPLE_CATALOG.length);
  assert.equal(bound[0]?.url, `/assets/${BUILTIN_SAMPLE_CATALOG[0]!.fileName}`);

  assert.throws(
    () => attachSampleUrls(BUILTIN_SAMPLE_CATALOG, {}),
    (err: unknown) => err instanceof Error && /Missing bundled asset URL for sample/.test(err.message),
  );
  assert.throws(
    () => attachSampleUrls([BUILTIN_SAMPLE_CATALOG[0]!], { [BUILTIN_SAMPLE_CATALOG[0]!.fileName]: '   ' }),
    (err: unknown) => err instanceof Error && /Missing bundled asset URL/.test(err.message),
  );

  // HTTP 200 OK
  const payload = Uint8Array.of(0x73, 0x63, 0x73);
  const fetched = await fetchSampleBytes('/assets/test.scs', async () => ({
    ok: true,
    status: 200,
    async arrayBuffer() {
      return payload.buffer;
    },
  }));
  assert.deepEqual(fetched, payload);

  // HTTP 404 error
  await assert.rejects(
    () =>
      fetchSampleBytes('/assets/missing.scs', async () => ({
        ok: false,
        status: 404,
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      })),
    (err: unknown) => err instanceof Error && /Не удалось загрузить пример \(404\)/.test(err.message),
  );

  // Network failure
  await assert.rejects(
    () =>
      fetchSampleBytes('/assets/offline.scs', async () => {
        throw new TypeError('Failed to fetch');
      }),
    (err: unknown) => err instanceof TypeError && /Failed to fetch/.test(err.message),
  );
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
  assert.throws(
    () => assertValidScs(src),
    (err: unknown) => err instanceof assert.AssertionError && /unexpected identifier "minsk_city"/.test(err.message),
  );
});
