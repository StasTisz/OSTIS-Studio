import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import type { Point, ScgContour, ScgNode } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { extractScsLayoutBlock, OSTIS_LAYOUT_MARKER } from '../src/serialization/scs/layoutSchema.ts';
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

test('real GWF samples (kr_variant_100.gwf & infosec_structural_specification.gwf) preserve geometry via @ostis-studio-layout:v1', () => {
  for (const name of ['kr_variant_100.gwf', 'infosec_structural_specification.gwf']) {
    const raw = readFileSync(new URL(`../src/app/samples/${name}`, import.meta.url));
    const gwf = readGwf(new Uint8Array(raw));
    const exported = writeScs(gwf.document, { includeLayout: true });
    assertValidScs(exported.text);

    const parsed = readScs(exported.text);
    assert.equal(parsed.hasLayout, true, `${name} should restore layout`);
    assert.deepEqual(parsed.warnings, []);
    layoutScgDocument(parsed.document, { pinnedIds: parsed.layoutRestoredIds });

    const origBuses = [...gwf.document.elements.values()].filter((e) => e.kind === 'bus');
    const reBuses = [...parsed.document.elements.values()].filter((e) => e.kind === 'bus');
    assert.equal(reBuses.length, origBuses.length, `${name} bus count`);

    const origContours = [...gwf.document.elements.values()].filter((e): e is ScgContour => e.kind === 'contour');
    const reContours = [...parsed.document.elements.values()].filter((e): e is ScgContour => e.kind === 'contour');
    assert.equal(reContours.length, origContours.length, `${name} contour count`);
  }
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
