import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import type { Point, ScgContour, ScgNode } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { applyScsLayout } from '../src/serialization/scs/layoutImport.ts';
import {
  extractScsLayoutBlock,
  MAX_LAYOUT_ALIASES_PER_NODE,
  OSTIS_LAYOUT_MARKER,
} from '../src/serialization/scs/layoutSchema.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

function assertPointClose(actual: Point, expected: Point, label: string, eps = 0.05): void {
  assert.ok(
    Math.abs(actual.x - expected.x) <= eps && Math.abs(actual.y - expected.y) <= eps,
    `${label}: expected (${expected.x}, ${expected.y}), got (${actual.x}, ${actual.y})`,
  );
}

test('writeScs({ includeLayout: true }) + readScs lossless round-trips nodes, aliases, buses, bends, links, sets, and contours', () => {
  const doc = createDocument();

  const contour = createContour(doc, {
    systemIdtf: 'subj_domain',
    points: [
      { x: 40, y: 30 },
      { x: 640, y: 30 },
      { x: 640, y: 420 },
      { x: 40, y: 420 },
    ],
  });

  const hub = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_hub',
    parentId: contour.id,
    pos: { x: 140, y: 120 },
  });
  const bus = createBus(doc, {
    ownerId: hub.id,
    parentId: contour.id,
    points: [
      { x: 140, y: 120 },
      { x: 140, y: 340 },
    ],
  });

  const targetA = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'item_alpha',
    parentId: contour.id,
    pos: { x: 380, y: 160 },
  });
  const targetB = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'item_beta',
    parentId: contour.id,
    pos: { x: 380, y: 260 },
  });

  // Inlined { item_alpha; item_beta } tuple set inside contour.
  const setNode = createNode(doc, {
    scType: ScType.ConstNodeTuple.value,
    parentId: contour.id,
    pos: { x: 260, y: 210 },
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: setNode.id,
    endId: targetA.id,
    parentId: contour.id,
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: setNode.id,
    endId: targetB.id,
    parentId: contour.id,
  });

  const relMain = createNode(doc, {
    scType: ScType.ConstNodeNonRole.value,
    systemIdtf: 'nrel_parts',
    parentId: contour.id,
    pos: { x: 220, y: 140 },
  });
  const relClone = createNode(doc, {
    scType: ScType.ConstNodeNonRole.value,
    systemIdtf: 'nrel_parts',
    visualAliasOfId: relMain.id,
    parentId: contour.id,
    pos: { x: 250, y: 300 },
  });

  const edgeFromBus = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: bus.id,
    endId: setNode.id,
    beginDot: 0.45,
    points: [{ x: 205, y: 210 }],
    parentId: contour.id,
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: relClone.id,
    endId: edgeFromBus.id,
    endDot: 0.5,
    parentId: contour.id,
  });

  // Anonymous helper node `... (* -> ... *)` and an sc-link containing `*/`.
  const outer = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'outer_topic',
    pos: { x: 760, y: 120 },
  });
  const noteRel = createNode(doc, {
    scType: ScType.ConstNodeNonRole.value,
    systemIdtf: 'nrel_comment',
    pos: { x: 840, y: 60 },
  });
  const dangerousLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'a */ b /* nested' },
    pos: { x: 960, y: 120 },
  });
  const noteEdge = createPair(doc, {
    scType: ScType.ConstCommonArc.value,
    beginId: outer.id,
    endId: dangerousLink.id,
    points: [{ x: 860, y: 155 }],
  });
  createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: noteRel.id,
    endId: noteEdge.id,
    endDot: 0.5,
  });

  const exported = writeScs(doc, { includeLayout: true });
  assert.deepEqual(exported.warnings, []);
  assert.ok(exported.text.includes(`/* ${OSTIS_LAYOUT_MARKER}`));
  assertValidScs(exported.text);

  // Check raw `*/` inside the link JSON payload was safely escaped as `*\/` and comment is single-line.
  const markerIdx = exported.text.indexOf(`/* ${OSTIS_LAYOUT_MARKER}`);
  const commentInner = exported.text.slice(markerIdx + 3, exported.text.lastIndexOf('*/'));
  assert.ok(!commentInner.includes('*/'), 'JSON payload inside block comment must not contain raw "*/"');
  assert.ok(!commentInner.includes('\n'), 'Layout block comment must be formatted on a single line');

  const reimported = readScs(exported.text);
  assert.equal(reimported.hasLayout, true);
  assert.deepEqual(reimported.warnings, []);
  assert.ok(reimported.layoutRestoredIds && reimported.layoutRestoredIds.size > 0);

  // Calling incremental layout with pinnedIds leaves every coordinate intact.
  layoutScgDocument(reimported.document, { pinnedIds: reimported.layoutRestoredIds });

  const allRe = [...reimported.document.elements.values()];
  const reContours = allRe.filter((e): e is ScgContour => e.kind === 'contour');
  assert.equal(reContours.length, 1);
  assert.deepEqual(reContours[0]!.points, contour.points);

  const reNodes = allRe.filter((e): e is ScgNode => e.kind === 'node');
  const reOuter = reNodes.find((n) => n.systemIdtf === 'outer_topic');
  assert.ok(reOuter);
  assertPointClose(reOuter.pos, outer.pos, 'outer_topic');

  const reLink = reNodes.find((n) => n.content.data === 'a */ b /* nested');
  assert.ok(reLink);
  assertPointClose(reLink.pos, dangerousLink.pos, 'dangerousLink');

  const reSet = reNodes.find((n) => n.systemIdtf.startsWith('..set_'));
  assert.ok(reSet);
  assertPointClose(reSet.pos, setNode.pos, 'inlined set node');

  const reRelPrimary = reNodes.find((n) => n.systemIdtf === 'nrel_parts' && n.visualAliasOfId === undefined);
  const reRelClone = reNodes.find((n) => n.systemIdtf === 'nrel_parts' && n.visualAliasOfId !== undefined);
  assert.ok(reRelPrimary && reRelClone);
  assertPointClose(reRelPrimary.pos, relMain.pos, 'nrel_parts primary');
  assertPointClose(reRelClone.pos, relClone.pos, 'nrel_parts clone');

  const reBuses = allRe.filter((e) => e.kind === 'bus');
  assert.equal(reBuses.length, 1);
  assert.deepEqual(reBuses[0]!.points, bus.points);

  const reBusPair = allRe.find((e) => e.kind === 'pair' && e.beginId === reBuses[0]!.id);
  assert.ok(reBusPair && reBusPair.kind === 'pair');
  assert.equal(reBusPair.beginDot, 0.45);
  assert.deepEqual(reBusPair.points, [{ x: 205, y: 210 }]);
});

test('real GWF and SCs samples preserve full geometry (nodes, pairs, buses, contours) via @ostis-studio-layout:v1', () => {
  const gwfCases: [string, string][] = [
    ['kr_variant_100.gwf', '../src/app/samples/kr_variant_100.gwf'],
    ['infosec_structural_specification.gwf', '../src/app/samples/infosec_structural_specification.gwf'],
    ['mercury.gwf', '../standards/gwf-samples/mercury.gwf'],
    ['venus.gwf', '../standards/gwf-samples/venus.gwf'],
    ['test1.gwf', '../standards/gwf-samples/test1.gwf'],
  ];
  for (const [name, relPath] of gwfCases) {
    const raw = readFileSync(new URL(relPath, import.meta.url));
    const gwf = readGwf(new Uint8Array(raw));
    const exported = writeScs(gwf.document, { includeLayout: true });
    assertValidScs(exported.text);

    const parsed = readScs(exported.text);
    assert.equal(parsed.hasLayout, true, `${name} should restore layout`);
    assert.deepEqual(parsed.warnings, [], `${name} read warnings`);
    const restoredIds = parsed.layoutRestoredIds!;
    assert.ok(restoredIds);

    const origBuses = [...gwf.document.elements.values()].filter((e) => e.kind === 'bus');
    const reBuses = [...parsed.document.elements.values()].filter((e) => e.kind === 'bus');
    assert.equal(reBuses.length, origBuses.length, `${name} bus count`);

    const origContours = [...gwf.document.elements.values()].filter((e): e is ScgContour => e.kind === 'contour');
    const reContours = [...parsed.document.elements.values()].filter((e): e is ScgContour => e.kind === 'contour');
    assert.equal(reContours.length, origContours.length, `${name} contour count`);

    // Verify no phantom node inflation and full layout restoration (C1, M3, M10).
    const reNodes = [...parsed.document.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
    const rePairs = [...parsed.document.elements.values()].filter((e) => e.kind === 'pair');
    const origNodes = [...gwf.document.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
    const unrestoredNodes = reNodes.filter((n) => !restoredIds.has(n.id));
    const unrestoredPairs = rePairs.filter((p) => !restoredIds.has(p.id));
    if (name === 'infosec_structural_specification.gwf') {
      // Only the single cross-contour root hub (`..node_2` referenced from inside `..contour_1`)
      // creates a local contour proxy node (previously C1 created +20 phantom nodes and 87 unrestored pairs).
      assert.equal(reNodes.length, origNodes.length + 1, `${name}: no C1 cross-contour phantom clones`);
      assert.equal(unrestoredNodes.length, 1, `${name}: only the cross-contour proxy hub is unpinned`);
      const c2 = reContours.find((c) =>
        Object.values(c.mainIdtfs).includes('Предметная область информационной безопасности'),
      );
      assert.ok(c2);
      assert.equal(
        reNodes.filter((n) => n.parentId === c2.id && !restoredIds.has(n.id)).length,
        0,
        `${name}: 100% of ..contour_2 nodes restored`,
      );
      assert.equal(
        rePairs.filter((p) => p.parentId === c2.id && !restoredIds.has(p.id)).length,
        0,
        `${name}: 100% of ..contour_2 pairs restored`,
      );
    } else {
      assert.equal(reNodes.length, origNodes.length, `${name}: exact node count preserved`);
      assert.equal(unrestoredNodes.length, 0, `${name}: 100% of nodes restored`);
      assert.equal(unrestoredPairs.length, 0, `${name}: 100% of pairs restored`);
    }

    layoutScgDocument(parsed.document, { pinnedIds: restoredIds });
  }

  // Contour internal predicates (`c = [* -> rrel_key_sc_element: x;; *];;`) preserve node count & layout (M2).
  const specSrc = readFileSync(
    new URL('../standards/metasystem-samples/ostis_standard_specification.scs', import.meta.url),
    'utf8',
  );
  const r1 = readScs(specSrc);
  layoutScgDocument(r1.document);
  const expSpec = writeScs(r1.document, { includeLayout: true });
  assertValidScs(expSpec.text);
  const r2 = readScs(expSpec.text);
  assert.deepEqual(r2.warnings, []);
  const r1Nodes = [...r1.document.elements.values()].filter((e) => e.kind === 'node');
  const r2Nodes = [...r2.document.elements.values()].filter((e) => e.kind === 'node');
  const r2Pairs = [...r2.document.elements.values()].filter((e) => e.kind === 'pair');
  assert.equal(r2Nodes.length, r1Nodes.length, 'ostis_standard_specification: no phantom proxy node (M2)');
  assert.equal(
    r2Nodes.filter((n) => !r2.layoutRestoredIds?.has(n.id)).length,
    0,
    'ostis_standard_specification: all nodes restored',
  );
  assert.equal(
    r2Pairs.filter((p) => !r2.layoutRestoredIds?.has(p.id)).length,
    0,
    'ostis_standard_specification: all pairs restored',
  );
});

test('manual edits appended in Notepad preserve saved node coordinates and incrementally lay out new nodes', () => {
  const doc = createDocument();
  const conceptA = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_a',
    pos: { x: 100, y: 120 },
  });
  const itemA = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'item_a', pos: { x: 260, y: 120 } });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: conceptA.id, endId: itemA.id });

  const exported = writeScs(doc, { includeLayout: true });
  const markerIdx = exported.text.indexOf(`/* ${OSTIS_LAYOUT_MARKER}`);
  const editedScs =
    exported.text.slice(0, markerIdx) +
    '\nconcept_new_topic -> item_new_1; item_new_2;;\n\n' +
    exported.text.slice(markerIdx);

  assertValidScs(editedScs);
  const reloaded = readScs(editedScs);
  assert.equal(reloaded.hasLayout, true);
  assert.ok(reloaded.layoutRestoredIds);

  layoutScgDocument(reloaded.document, { pinnedIds: reloaded.layoutRestoredIds });

  const nodes = [...reloaded.document.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
  const reConceptA = nodes.find((n) => n.systemIdtf === 'concept_a')!;
  const reItemA = nodes.find((n) => n.systemIdtf === 'item_a')!;
  assertPointClose(reConceptA.pos, { x: 100, y: 120 }, 'pinned concept_a');
  assertPointClose(reItemA.pos, { x: 260, y: 120 }, 'pinned item_a');

  const newTopic = nodes.find((n) => n.systemIdtf === 'concept_new_topic')!;
  const newItem1 = nodes.find((n) => n.systemIdtf === 'item_new_1')!;
  assert.ok(Number.isFinite(newTopic.pos.x) && Number.isFinite(newTopic.pos.y));
  assert.ok(
    newTopic.pos.x > 260,
    `newly added concept_new_topic should sit right of pinned bbox, got x=${newTopic.pos.x}`,
  );
  assert.notDeepEqual(newTopic.pos, newItem1.pos);
});

test('corrupted JSON, unsupported version, or spoofed marker inside link text degrades gracefully without throwing', () => {
  const baseScs = 'sc_node_class -> concept_safe;;\nconcept_safe -> item_safe;;\n';

  const brokenJson = `${baseScs}\n/* ${OSTIS_LAYOUT_MARKER}\n{ broken json !!\n*/\n`;
  assert.equal(extractScsLayoutBlock(brokenJson), undefined);
  const resBroken = readScs(brokenJson);
  assert.equal(resBroken.hasLayout, undefined);
  layoutScgDocument(resBroken.document);

  const futureVersion = `${baseScs}\n/* @ostis-studio-layout:v99\n{"version":99,"nodes":{}}\n*/\n`;
  assert.equal(extractScsLayoutBlock(futureVersion), undefined);
  const resFuture = readScs(futureVersion);
  assert.equal(resFuture.hasLayout, undefined);

  const spoofedInLink =
    'concept_safe => nrel_note: [example /* @ostis-studio-layout:v1 {"version":1,"nodes":{}} */ text];;\n';
  assert.equal(extractScsLayoutBlock(spoofedInLink), undefined);
  const resSpoofed = readScs(spoofedInLink);
  assert.equal(resSpoofed.hasLayout, undefined);
});

test('layout schema and import resist prototype pollution (C2), bus hijacking (C3), contour cycles (C11), link keys (M13), and DoS limits (m3)', () => {
  // C2: Object.prototype keys (`toString`, `constructor`, `__proto__`) never crash or pollute prototypes.
  const protoNodeSrc =
    'toString -> constructor;;\n/* @ostis-studio-layout:v1 {"version":1,"nodes":{"other":{"x":1,"y":2}}} */\n';
  const protoNodeRes = readScs(protoNodeSrc);
  assert.equal(protoNodeRes.hasLayout, false);
  for (const el of protoNodeRes.document.elements.values()) {
    if (el.kind === 'node') {
      assert.ok(Number.isFinite(el.pos.x) && Number.isFinite(el.pos.y));
    }
  }

  const protoContourSrc =
    'toString = [* a -> b;; *];;\n/* @ostis-studio-layout:v1 {"version":1,"nodes":{},"contours":{"other":{"points":[{"x":0,"y":0},{"x":10,"y":0},{"x":10,"y":10}]}}} */\n';
  assert.doesNotThrow(() => readScs(protoContourSrc));

  const protoKeyBlock = extractScsLayoutBlock(
    'a -> b;; /* @ostis-studio-layout:v1 {"version":1,"nodes":{"__proto__":{"x":1,"y":2},"a":{"x":10,"y":20}}} */',
  );
  assert.ok(protoKeyBlock);
  assert.equal(Object.getPrototypeOf(protoKeyBlock.nodes), null);
  assert.equal(Object.hasOwn(protoKeyBlock.nodes, '__proto__'), true);

  // C3: Bus hijacking via tampered @ostis-studio-layout:v1 cannot alter graph semantics.
  const hijackPrimary =
    'a -> b;;\nc -> d;;\n/* @ostis-studio-layout:v1 {"version":1,"nodes":{"a":{"x":0,"y":0},"b":{"x":10,"y":0},"c":{"x":0,"y":50},"d":{"x":10,"y":50}},"buses":[{"owner":"c","points":[{"x":0,"y":50},{"x":0,"y":100}]}],"edges":{"|a|b|0xc8b0||1":{"beginBus":0}}} */\n';
  const hijacked1 = writeScs(readScs(hijackPrimary).document).text;
  assert.match(hijacked1, /\ba -> b;;/);
  assert.match(hijacked1, /\bc -> d;;/);

  const hijackAttr =
    'a => nrel_rel: b;;\nc -> d;;\n/* @ostis-studio-layout:v1 {"version":1,"nodes":{"a":{"x":0,"y":0},"b":{"x":10,"y":0},"nrel_rel":{"x":5,"y":5},"c":{"x":0,"y":50},"d":{"x":10,"y":50}},"buses":[{"owner":"c","points":[{"x":0,"y":50},{"x":0,"y":100}]}],"edges":{"attr:|a|b|0x824|nrel_rel|1|nrel_rel|1":{"endBus":0}}} */\n';
  const hijacked2 = writeScs(readScs(hijackAttr).document).text;
  assert.match(hijacked2, /\ba => nrel_rel: b;;/);

  const hijackContour =
    'c1 = [* a -> b;; *];;\nc1 -> x;;\nc1 = [link_c1];;\n/* @ostis-studio-layout:v1 {"version":1,"nodes":{"c1":{"x":10,"y":20,"aliases":[{"x":99,"y":99}]},"x":{"x":50,"y":50}},"buses":[{"owner":"c1","points":[{"x":10,"y":20},{"x":10,"y":80}]}],"edges":{"|c1|x|0xc8b0||1":{"beginBus":0}}} */\n';
  const hijackedContourDoc = readScs(hijackContour).document;
  const contourEdge = [...hijackedContourDoc.elements.values()].find(
    (e) =>
      e.kind === 'pair' &&
      hijackedContourDoc.elements.get(e.endId)?.kind === 'node' &&
      (hijackedContourDoc.elements.get(e.endId) as ScgNode).systemIdtf === 'x',
  );
  assert.ok(contourEdge && contourEdge.kind === 'pair');
  assert.equal(
    hijackedContourDoc.elements.get(contourEdge.beginId)?.kind,
    'contour',
    'contour endpoint must never be hijacked onto a node bus sharing the same key',
  );

  // C11: applyScsLayout handles cyclic contour parentId without RangeError stack overflow.
  const cycDoc = createDocument();
  const cA = createContour(cycDoc, {
    systemIdtf: 'cA',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  });
  const cB = createContour(cycDoc, {
    systemIdtf: 'cB',
    parentId: cA.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  });
  cA.parentId = cB.id;
  assert.doesNotThrow(() => applyScsLayout(cycDoc, { version: 1, nodes: {} }));

  // M13: Links with `..my_link` or invalid Cyrillic systemIdtf restore their layout coordinates.
  const linkDoc = createDocument();
  const localLink = createNode(linkDoc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: '..my_link',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'hello' },
    pos: { x: 111, y: 222 },
  });
  const cyrLink = createNode(linkDoc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'Кириллица',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'текст' },
    pos: { x: 333, y: 444 },
  });
  const linkExp = writeScs(linkDoc, { includeLayout: true });
  assertValidScs(linkExp.text);
  const linkRe = readScs(linkExp.text);
  const reNodes = [...linkRe.document.elements.values()].filter((e): e is ScgNode => e.kind === 'node');
  const reLocal = reNodes.find((n) => n.content.data === 'hello');
  const reCyr = reNodes.find((n) => n.content.data === 'текст');
  assert.ok(reLocal && reCyr);
  assertPointClose(reLocal.pos, localLink.pos, '..my_link pos');
  assertPointClose(reCyr.pos, cyrLink.pos, 'cyrillic link pos');

  // m3: Oversized alias array in untrusted JSON layout is rejected cleanly.
  const hugeAliases = Array.from({ length: MAX_LAYOUT_ALIASES_PER_NODE + 1 }, () => ({ x: 1, y: 2 }));
  const hugeBlock = extractScsLayoutBlock(
    `a -> b;; /* @ostis-studio-layout:v1 ${JSON.stringify({ version: 1, nodes: { a: { x: 0, y: 0, aliases: hugeAliases } } })} */`,
  );
  assert.equal(hugeBlock, undefined);
});
