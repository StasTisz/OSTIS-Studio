import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { computeSemanticDelta, projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { CONTOUR_SC_TYPE, ScType } from '../src/core/types.ts';

test('projectDocumentSemantics collapses visual aliases, omits buses, enforces strict scType, and preserves metadata', () => {
  const doc = createDocument();

  const contour = createContour(doc, {
    systemIdtf: 'subj_domain',
    mainIdtfs: { lang_ru: 'Предметная область' },
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
  });
  contour.scAddr = 1001;

  // Canonical node uses inferredScType only visually; semantic scType remains ConstNode!
  const hub = createNode(doc, {
    scType: ScType.ConstNode.value,
    inferredScType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_hub',
    mainIdtfs: { lang_ru: 'Хаб' },
    parentId: contour.id,
  });
  hub.scAddr = 2001;

  const alias1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: hub.id,
    systemIdtf: 'concept_hub',
    parentId: contour.id,
  });

  const chainedAlias = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: alias1.id,
    systemIdtf: 'concept_hub',
    parentId: contour.id,
  });

  const bus = createBus(doc, {
    ownerId: hub.id,
    parentId: contour.id,
    points: [
      { x: 10, y: 10 },
      { x: 10, y: 120 },
    ],
  });

  const urlLink = createNode(doc, {
    scType: ScType.ConstNodeLinkClass.value,
    systemIdtf: 'ref_url',
    parentId: contour.id,
    content: {
      kind: 'url',
      mimeType: 'text/uri-list',
      fileName: '',
      visible: true,
      data: 'https://ostis.net',
    },
  });

  const danglingTarget = createNode(doc, {
    scType: ScType.VarNode.value,
    systemIdtf: '_target',
    parentId: 'missing-contour-999',
  });

  const pairFromBus = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: bus.id,
    endId: urlLink.id,
    parentId: contour.id,
  });
  pairFromBus.scAddr = 3001;

  const pairFromAlias = createPair(doc, {
    scType: ScType.VarCommonArc.value,
    beginId: chainedAlias.id,
    endId: danglingTarget.id,
    parentId: NO_PARENT,
  });

  const projection = projectDocumentSemantics(doc);

  // Buses and alias clones are excluded from projected elements.
  assert.equal(projection.elements.has(bus.id), false);
  assert.equal(projection.elements.has(alias1.id), false);
  assert.equal(projection.elements.has(chainedAlias.id), false);
  assert.equal(projection.elements.size, 6);

  assert.equal(projection.busOwnerByBusId.get(bus.id), hub.id);
  assert.equal(projection.canonicalIdByElementId.get(alias1.id), hub.id);
  assert.equal(projection.canonicalIdByElementId.get(chainedAlias.id), hub.id);

  // Contour gets CONTOUR_SC_TYPE and retains scAddr.
  const projContour = projection.elements.get(contour.id)!;
  assert.equal(projContour.kind, 'contour');
  assert.equal(projContour.scType, CONTOUR_SC_TYPE);
  assert.equal(projContour.scAddr, 1001);

  // Canonical node ignores inferredScType, keeps true ConstNode scType and records collapsed aliases.
  const projHub = projection.elements.get(hub.id)!;
  assert.equal(projHub.scType, ScType.ConstNode.value);
  assert.equal(projHub.scAddr, 2001);
  assert.deepEqual(projHub.visualAliasIds, [alias1.id, chainedAlias.id]);

  // sc_link_class + URL payload survive untouched.
  const projLink = projection.elements.get(urlLink.id)!;
  assert.equal(projLink.scType, ScType.ConstNodeLinkClass.value);
  assert.equal(projLink.content?.kind, 'url');
  assert.equal(projLink.content?.data, 'https://ostis.net');

  // Dangling parentId normalizes to NO_PARENT.
  assert.equal(projection.elements.get(danglingTarget.id)?.parentId, NO_PARENT);

  // Pairs resolve both bus and chained alias endpoints back to `hub.id`.
  const projPairBus = projection.elements.get(pairFromBus.id)!;
  assert.equal(projPairBus.beginId, hub.id);
  assert.equal(projPairBus.endId, urlLink.id);
  assert.equal(projPairBus.scAddr, 3001);

  const projPairAlias = projection.elements.get(pairFromAlias.id)!;
  assert.equal(projPairAlias.beginId, hub.id);
  assert.equal(projPairAlias.endId, danglingTarget.id);
});

test('projectDocumentSemantics safely handles cyclic visualAliasOfId references', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_b', visualAliasOfId: a.id });
  a.visualAliasOfId = b.id;

  const projection = projectDocumentSemantics(doc);
  assert.ok(projection.canonicalIdByElementId.has(a.id));
  assert.ok(projection.canonicalIdByElementId.has(b.id));
  assert.ok(projection.elements.size >= 1);
});

test('computeSemanticDelta detects semantic creates, updates, and deletes while ignoring visual-only edits', () => {
  const doc = createDocument();
  const a = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'node_a',
    mainIdtfs: { lang_ru: 'Узел А' },
    pos: { x: 10, y: 20 },
  });
  const b = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'node_b',
    pos: { x: 100, y: 20 },
  });
  const pair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: a.id, endId: b.id });

  const baseProj = projectDocumentSemantics(doc);

  // Purely graphical edits produce an empty semantic delta.
  a.pos = { x: 500, y: 300 };
  a.inferredScType = ScType.ConstNodeClass.value;
  createBus(doc, {
    ownerId: a.id,
    points: [
      { x: 500, y: 300 },
      { x: 500, y: 400 },
    ],
  });
  createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: a.id, systemIdtf: 'node_a' });
  const afterVisualProj = projectDocumentSemantics(doc);
  assert.deepEqual(computeSemanticDelta(baseProj, afterVisualProj), {
    created: [],
    updated: [],
    deletedIds: [],
  });

  // Semantic edits: update `a`, add `c`, delete `pair`.
  a.systemIdtf = 'node_a_renamed';
  a.mainIdtfs.lang_en = 'Node A';
  const c = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_c' });
  doc.elements.delete(pair.id);

  const afterSemanticProj = projectDocumentSemantics(doc);
  const delta = computeSemanticDelta(afterVisualProj, afterSemanticProj);
  assert.deepEqual(
    delta.created.map((el) => el.id),
    [c.id],
  );
  assert.deepEqual(
    delta.updated.map((el) => el.id),
    [a.id],
  );
  assert.deepEqual(delta.deletedIds, [pair.id]);
});

test('computeSemanticDelta emits delete+create (never update) when an element id changes semantic kind', () => {
  const prevDoc = createDocument();
  createNode(prevDoc, { scType: ScType.ConstNode.value, systemIdtf: 'slot_1' });

  const nextDoc = createDocument();
  createContour(nextDoc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
    systemIdtf: 'slot_1',
  });

  const delta = computeSemanticDelta(projectDocumentSemantics(prevDoc), projectDocumentSemantics(nextDoc));
  assert.deepEqual(delta.deletedIds, ['1']);
  assert.equal(delta.updated.length, 0);
  assert.equal(delta.created.length, 1);
  assert.equal(delta.created[0]?.kind, 'contour');
});
