import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { NO_PARENT, validateDocument } from '../src/core/document.ts';
import { buildDisplayLabelResolver, type ScgDocument, type ScgNode, type ScgPair } from '../src/core/model.ts';
import { projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { buildSceneGeometry, pointInPolygon } from '../src/rendering/geometry.ts';
import { nodeExtent } from '../src/rendering/layout/context.ts';
import { computeScgLayout, layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

function assertSemanticGraphPreserved(before: ScgDocument, after: ScgDocument, label: string): void {
  const projA = projectDocumentSemantics(before);
  const projB = projectDocumentSemantics(after);

  const summarize = (proj: ReturnType<typeof projectDocumentSemantics>) => {
    const counts = { node: 0, pair: 0, contour: 0 };
    let localIdCount = 0;
    const systemIdtfs = new Set<string>();
    const pairTypes = new Map<number, number>();
    const namedMainIdtfs = new Map<string, Readonly<Record<string, string>>>();
    const namedMemberContours = new Map<string, string[]>();
    const namedEdges: string[] = [];

    const contourName = (cid: string): string => {
      const c = proj.elements.get(cid);
      return c !== undefined && c.systemIdtf.length > 0 && !c.systemIdtf.startsWith('..') ? c.systemIdtf : '<local>';
    };

    for (const el of proj.elements.values()) {
      counts[el.kind]++;
      const isNamed = el.systemIdtf.length > 0 && !el.systemIdtf.startsWith('..');
      if (el.systemIdtf.startsWith('..')) {
        localIdCount++;
      } else if (isNamed) {
        systemIdtfs.add(`${el.kind}:${el.systemIdtf}`);
        if (Object.keys(el.mainIdtfs).length > 0) {
          namedMainIdtfs.set(`${el.kind}:${el.systemIdtf}`, el.mainIdtfs);
        }
        if (el.memberContourIds !== undefined && el.memberContourIds.length > 0) {
          namedMemberContours.set(`${el.kind}:${el.systemIdtf}`, el.memberContourIds.map(contourName).sort());
        }
      }
      if (el.kind === 'pair') {
        pairTypes.set(el.scType, (pairTypes.get(el.scType) ?? 0) + 1);
        const beg = el.beginId !== undefined ? proj.elements.get(el.beginId) : undefined;
        const end = el.endId !== undefined ? proj.elements.get(el.endId) : undefined;
        if (
          beg !== undefined &&
          end !== undefined &&
          beg.systemIdtf.length > 0 &&
          !beg.systemIdtf.startsWith('..') &&
          end.systemIdtf.length > 0 &&
          !end.systemIdtf.startsWith('..')
        ) {
          namedEdges.push(`${beg.systemIdtf}|0x${el.scType.toString(16)}|${end.systemIdtf}`);
        }
      }
    }
    namedEdges.sort();
    return { counts, localIdCount, systemIdtfs, pairTypes, namedMainIdtfs, namedMemberContours, namedEdges };
  };

  const a = summarize(projA);
  const b = summarize(projB);
  assert.deepEqual(b.counts, a.counts, `${label}: semantic element counts must survive SCs round-trip`);
  assert.equal(b.localIdCount, a.localIdCount, `${label}: local anonymous node count must survive SCs round-trip`);
  assert.deepEqual(
    [...b.systemIdtfs].sort(),
    [...a.systemIdtfs].sort(),
    `${label}: named semantic elements must survive SCs round-trip`,
  );
  assert.deepEqual(b.pairTypes, a.pairTypes, `${label}: pair ScType histogram must survive SCs round-trip`);
  assert.deepEqual(b.namedMainIdtfs, a.namedMainIdtfs, `${label}: named mainIdtfs must survive SCs round-trip`);
  assert.deepEqual(
    b.namedMemberContours,
    a.namedMemberContours,
    `${label}: named contour memberships must survive SCs round-trip`,
  );
  assert.deepEqual(b.namedEdges, a.namedEdges, `${label}: named pair connectivity must survive SCs round-trip`);
}

function countNodeOverlaps(doc: ScgDocument): number {
  const resolveLabel = buildDisplayLabelResolver(doc);
  const nodes = [...doc.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
  let overlaps = 0;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    const ea = nodeExtent(a, resolveLabel);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const eb = nodeExtent(b, resolveLabel);
      if (!(
        a.pos.x + ea.right <= b.pos.x - eb.left ||
        b.pos.x + eb.right <= a.pos.x - ea.left ||
        a.pos.y + ea.bottom <= b.pos.y - eb.top ||
        b.pos.y + eb.bottom <= a.pos.y - ea.top
      )) {
        overlaps++;
      }
    }
  }
  return overlaps;
}

function assertRoutedBusesHealthy(doc: ScgDocument): number {
  const buses = [...doc.elements.values()].filter((e) => e.kind === 'bus');
  for (const bus of buses) {
    assert.ok(bus.points.length >= 2, `bus ${bus.id} must have >= 2 points`);
    const totalLen = bus.points.slice(1).reduce((sum, pt, idx) => {
      const prev = bus.points[idx]!;
      return sum + Math.hypot(pt.x - prev.x, pt.y - prev.y);
    }, 0);
    assert.ok(totalLen >= 40, `bus ${bus.id} must have non-trivial routed length (${totalLen})`);

    if (bus.parentId !== NO_PARENT) {
      const contour = doc.elements.get(bus.parentId);
      assert.equal(contour?.kind, 'contour');
      if (contour?.kind === 'contour') {
        for (const pt of bus.points) {
          assert.equal(pointInPolygon(contour.points, pt), true, `bus ${bus.id} point must stay inside its contour`);
        }
      }
    }

    const attached = [...doc.elements.values()].filter(
      (e) => e.kind === 'pair' && (e.beginId === bus.id || e.endId === bus.id),
    );
    const dots = attached.map((p) => (p.kind === 'pair' ? (p.beginId === bus.id ? p.beginDot : p.endDot) : 0));
    for (const d of dots) {
      assert.ok(Number.isFinite(d) && d > 0 && d < bus.points.length - 1, `bus dot out of range: ${d}`);
    }
    const uniqueDots = new Set(dots.map((d) => d.toFixed(4)));
    assert.equal(uniqueDots.size, dots.length, `bus ${bus.id} pairs must have distinct attachment dots`);
  }
  return buses.length;
}

/** Generates a valid OSTIS 0.10 SCs knowledge base exceeding 1000 lines with multiple domains, contours, hubs, and i18n labels. */
function generateLargeScsKnowledgeBase(): string {
  const lines: string[] = [];
  const domains = 6;
  const classesPerDomain = 8;
  const instancesPerClass = 4;

  lines.push('sc_node_class -> subject_domain; structural_specification; theoretic_set_ontology; lang_ru; lang_en;;');
  lines.push('sc_node_non_role_relation -> nrel_main_idtf; nrel_inclusion; nrel_ontology; nrel_part_of; nrel_uses;;');
  lines.push(
    'sc_node_role_relation -> rrel_maximum_studied_object_class; rrel_not_maximum_studied_object_class; rrel_explored_relation;;',
  );
  lines.push('');

  for (let d = 1; d <= domains; d++) {
    const sd = `subject_domain_module_${d}`;
    const spec = `structural_specification_module_${d}`;
    const onto = `set_theoretic_ontology_module_${d}`;

    lines.push(`sc_node_structure -> ${sd}; ${spec}; ${onto};;`);
    lines.push(`subject_domain -> ${sd};;`);
    lines.push(`structural_specification -> ${spec};;`);
    lines.push(`theoretic_set_ontology -> ${onto};;`);
    lines.push(`${sd} => nrel_ontology: ${spec}; ${onto};;`);
    lines.push(`${sd} => nrel_main_idtf: [Предметная область модуля ${d}] (* <- lang_ru;; *);;`);
    lines.push(`${sd} => nrel_main_idtf: [Subject domain of module ${d}] (* <- lang_en;; *);;`);
    lines.push(`${spec} => nrel_main_idtf: [Структурная спецификация модуля ${d}] (* <- lang_ru;; *);;`);
    lines.push(`${onto} => nrel_main_idtf: [Онтология модуля ${d}] (* <- lang_ru;; *);;`);

    const classNames: string[] = [];
    for (let c = 1; c <= classesPerDomain; c++) {
      const cls = `concept_d${d}_entity_${c}`;
      classNames.push(cls);
      lines.push(`sc_node_class -> ${cls};;`);
      lines.push(`${cls} => nrel_main_idtf: [Сущность ${d}.${c}] (* <- lang_ru;; *);;`);
      lines.push(`${cls} => nrel_main_idtf: [Entity ${d}.${c}] (* <- lang_en;; *);;`);
    }

    // Structural specification contour: hub with 8+ branches -> triggers ScgBus routing.
    lines.push(`${spec} = [*`);
    lines.push(`  ${sd}`);
    lines.push(`    -> rrel_maximum_studied_object_class: ${classNames[0]};`);
    for (let c = 1; c < classNames.length; c++) {
      lines.push(`    -> rrel_not_maximum_studied_object_class: ${classNames[c]};`);
    }
    lines.push(`    -> rrel_explored_relation: nrel_part_of; nrel_uses;;`);
    lines.push('*];;');
    lines.push('');

    // Set-theoretic ontology contour: taxonomy hierarchy + cross links.
    lines.push(`${onto} = [*`);
    for (let c = 1; c < classNames.length; c++) {
      const parent = classNames[Math.floor((c - 1) / 2)]!;
      lines.push(`  ${parent} => nrel_inclusion: ${classNames[c]};;`);
    }
    lines.push(`  ${classNames[1]} => nrel_uses: ${classNames[2]};;`);
    lines.push(`  ${classNames[3]} => nrel_part_of: ${classNames[0]};;`);
    lines.push('*];;');
    lines.push('');

    // Subject domain contour: class -> instances + instance chain + links.
    lines.push(`${sd} = [*`);
    for (let c = 0; c < classNames.length; c++) {
      const cls = classNames[c]!;
      const instNames: string[] = [];
      for (let k = 1; k <= instancesPerClass; k++) {
        const inst = `inst_d${d}_c${c + 1}_n${k}`;
        instNames.push(inst);
        lines.push(`  sc_node -> ${inst};;`);
        lines.push(`  ${cls} -> ${inst};;`);
        lines.push(`  ${inst} => nrel_main_idtf: [Экземпляр ${d}.${c + 1}.${k}] (* <- lang_ru;; *);;`);
      }
      for (let k = 0; k < instNames.length - 1; k++) {
        lines.push(`  ${instNames[k]} => nrel_part_of: ${instNames[k + 1]};;`);
      }
      if (c > 0) {
        lines.push(`  ${instNames[0]} => nrel_uses: inst_d${d}_c${c}_n1;;`);
      }
    }
    lines.push('*];;');
    lines.push('');
  }

  return lines.join('\n');
}

test('infosec_kb.scs lays out with 0 cross-contour leaks, routed ScgBuses, 0 overlaps, balanced aspect, and verified SCs round-trip', () => {
  const src = fs.readFileSync(new URL('../src/app/samples/infosec_kb.scs', import.meta.url), 'utf8');
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);

  // Zero sibling cross-contour leaks (contour refs inside another contour become local sc_node_structure proxies).
  for (const el of document.elements.values()) {
    if (el.kind !== 'pair') continue;
    const b = document.elements.get(el.beginId);
    const e = document.elements.get(el.endId);
    if (b === undefined || e === undefined || b.kind === 'pair' || e.kind === 'pair') continue;
    const bp = b.kind === 'bus' ? document.elements.get(b.ownerId)?.parentId : b.parentId;
    const ep = e.kind === 'bus' ? document.elements.get(e.ownerId)?.parentId : e.parentId;
    assert.equal(bp, ep, `unexpected cross-contour pair ${el.id} (${bp} -> ${ep})`);
  }

  layoutScgDocument(document);
  assert.deepEqual(validateDocument(document), [], 'infosec_kb.scs must remain structurally valid after layout');

  assert.equal(countNodeOverlaps(document), 0, 'infosec_kb.scs must have 0 node/link/satellite overlaps');
  assert.ok(assertRoutedBusesHealthy(document) >= 1, 'infosec_kb.scs must have >= 1 healthy routed ScgBus');

  // Verify document-wide display label inheritance across contours without duplicating mainIdtfs.
  const resolveLabel = buildDisplayLabelResolver(document);
  const contourAsset = [...document.elements.values()].find(
    (e): e is ScgNode => e.kind === 'node' && e.systemIdtf === 'concept_asset' && e.parentId !== NO_PARENT,
  );
  assert.ok(contourAsset !== undefined);
  assert.equal(resolveLabel(contourAsset), 'Актив');
  assert.deepEqual(contourAsset.mainIdtfs, {}, 'inherited display label must not mutate contour node mainIdtfs');

  const geom = buildSceneGeometry(document);
  assert.ok(geom.bounds !== null);
  const w = geom.bounds.maxX - geom.bounds.minX;
  const h = geom.bounds.maxY - geom.bounds.minY;
  assert.ok(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0);
  const aspect = Math.max(w / h, h / w);
  assert.ok(aspect <= 4.0, `expected balanced scene aspect <= 4.0, got ${aspect.toFixed(2)}`);

  // Lossless round-trip after layout: verify valid SCs syntax, semantic graph preservation, and idempotency.
  const exported = writeScs(document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
  const reimported = readScs(exported.text);
  assert.deepEqual(reimported.warnings, []);
  assertSemanticGraphPreserved(document, reimported.document, 'infosec_kb.scs');
  const reexported = writeScs(reimported.document);
  assert.deepEqual(reexported.warnings, []);
  assertValidScs(reexported.text);
  assert.equal(reexported.text, exported.text, 'infosec_kb.scs round-trip must be idempotent');
});

test('kr_variant_100.scs and kr_variant_100_en.scs lay out with 0 overlaps, routed flight bus, and 0 bent noodles', () => {
  for (const rel of ['../src/app/samples/kr_variant_100.scs', '../src/app/samples/kr_variant_100_en.scs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    const { document, warnings } = readScs(src, { ignoreLayout: true });
    assert.deepEqual(warnings, []);

    const snap1 = computeScgLayout(document);
    const snap2 = computeScgLayout(document);
    assert.deepEqual(snap1, snap2, `${rel} layout must be bit-exact deterministic`);
    layoutScgDocument(document);
    assert.deepEqual(validateDocument(document), [], `${rel} must remain structurally valid after layout`);

    assert.equal(countNodeOverlaps(document), 0, `${rel} must have 0 overlaps`);
    assert.equal(
      assertRoutedBusesHealthy(document),
      2,
      `${rel} must route both concept_airplane and nrel_flight ScgBuses`,
    );
    const bentPairs = [...document.elements.values()].filter(
      (e): e is ScgPair => e.kind === 'pair' && e.points.length > 0,
    );
    assert.equal(
      bentPairs.length,
      0,
      `${rel} must have 0 bent noodles, found ${bentPairs.length} (${bentPairs.map((p) => p.id).join(', ')})`,
    );

    // Every visual alias clone must display the canonical node's human label consistently.
    const resolveLabel = buildDisplayLabelResolver(document);
    const flightNodes = [...document.elements.values()].filter(
      (e): e is ScgNode => e.kind === 'node' && e.systemIdtf === 'nrel_flight',
    );
    assert.ok(flightNodes.length >= 2, `${rel}: nrel_flight must split into definition hub + local instance tag`);
    for (const fn of flightNodes) {
      assert.notEqual(resolveLabel(fn), 'nrel_flight', `${rel}: clone must inherit human mainIdtf`);
    }
    if (rel.endsWith('_en.scs')) {
      const locationNodes = [...document.elements.values()].filter(
        (e): e is ScgNode => e.kind === 'node' && e.systemIdtf === 'nrel_location',
      );
      assert.ok(locationNodes.length >= 2);
      for (const loc of locationNodes) {
        assert.equal(resolveLabel(loc), 'location*');
      }
    }
  }
});

test('1000+ line synthetic SCs stress test: 0 overlaps, healthy buses, balanced aspect, deterministic, verified lossless round-trip', () => {
  const src = generateLargeScsKnowledgeBase();
  const lineCount = src.split('\n').length;
  assert.ok(lineCount >= 1000, `expected >= 1000 SCs lines, got ${lineCount}`);

  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);

  const run1 = computeScgLayout(document);
  const run2 = computeScgLayout(document);
  assert.deepEqual(run1, run2, 'large-scale layout must be bit-exact deterministic');
  assert.equal(
    run1.nodePositions.size + run1.pairShapes.size + run1.busPoints.size + run1.contourPoints.size,
    document.elements.size,
    'large-scale layout snapshot must account for every document element',
  );

  layoutScgDocument(document);
  assert.deepEqual(validateDocument(document), [], '1000+ line SCs document must remain valid after layout');
  assert.equal(countNodeOverlaps(document), 0, '1000+ line SCs layout must have 0 bounding-box overlaps');
  assert.ok(assertRoutedBusesHealthy(document) >= 4, 'each domain structural spec hub must get a healthy ScgBus');

  for (const el of document.elements.values()) {
    if (el.kind === 'node' && el.parentId !== NO_PARENT) {
      const contour = document.elements.get(el.parentId);
      assert.equal(contour?.kind, 'contour');
      if (contour?.kind === 'contour') {
        assert.equal(pointInPolygon(contour.points, el.pos), true, `node ${el.systemIdtf} must stay inside contour`);
      }
    }
  }

  const geom = buildSceneGeometry(document);
  assert.ok(geom.bounds !== null);
  const w = geom.bounds.maxX - geom.bounds.minX;
  const h = geom.bounds.maxY - geom.bounds.minY;
  const aspect = Math.max(w / h, h / w);
  assert.ok(aspect <= 4.5, `1000+ line SCs aspect ratio must be <= 4.5, got ${aspect.toFixed(2)}`);

  const exported = writeScs(document);
  assert.deepEqual(exported.warnings, []);
  assertValidScs(exported.text);
  const reimported = readScs(exported.text);
  assert.deepEqual(reimported.warnings, []);
  assertSemanticGraphPreserved(document, reimported.document, '1000+ line synthetic SCs');
  const reexported = writeScs(reimported.document);
  assert.deepEqual(reexported.warnings, []);
  assertValidScs(reexported.text);
  assert.equal(reexported.text, exported.text, '1000+ line synthetic SCs round-trip must be idempotent');
});
