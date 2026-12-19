import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { DEFAULT_WORKSPACE_IDTF, computeSemanticDelta, projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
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

test('projectDocumentSemantics deterministically collapses cyclic visualAliasOfId references to min id and remaps pairs', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_b', visualAliasOfId: a.id });
  const c = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_c', visualAliasOfId: b.id });
  a.visualAliasOfId = c.id;
  const target = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_target' });
  const pairFromB = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: b.id,
    endId: target.id,
  });

  const projection = projectDocumentSemantics(doc);
  assert.equal(projection.canonicalIdByElementId.get(a.id), a.id);
  assert.equal(projection.canonicalIdByElementId.get(b.id), a.id);
  assert.equal(projection.canonicalIdByElementId.get(c.id), a.id);
  assert.equal(projection.elements.size, 3); // canonical `a`, `target`, and `pairFromB`
  assert.equal(projection.elements.has(a.id), true);
  assert.equal(projection.elements.has(b.id), false);
  assert.equal(projection.elements.has(c.id), false);
  assert.deepEqual(projection.elements.get(a.id)?.visualAliasIds, [b.id, c.id]);
  assert.equal(projection.elements.get(pairFromB.id)?.beginId, a.id);
  assert.equal(projection.elements.get(pairFromB.id)?.endId, target.id);
});

test('B2: projectDocumentSemantics strips self-parent contour cycles to NO_PARENT', () => {
  const doc = createDocument();
  const contour = createContour(doc, {
    systemIdtf: 'self_parent_contour',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
  });
  contour.parentId = contour.id;

  const projection = projectDocumentSemantics(doc);
  const projContour = projection.elements.get(contour.id);
  assert.ok(projContour !== undefined);
  assert.equal(projContour.parentId, NO_PARENT);
  assert.equal(projContour.memberContourIds, undefined);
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

test('computeSemanticDelta ignores visual content.visible toggle and supports ignoreScAddr option', () => {
  const doc = createDocument();
  const link = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'doc_link',
    content: {
      kind: 'string',
      mimeType: 'text/plain',
      fileName: 'note.txt',
      visible: true,
      data: 'OSTIS 0.10',
    },
  });
  const baseProj = projectDocumentSemantics(doc);

  // Toggling purely visual link-card visibility must NOT produce a semantic update.
  link.content.visible = false;
  const afterToggleProj = projectDocumentSemantics(doc);
  assert.deepEqual(computeSemanticDelta(baseProj, afterToggleProj), {
    created: [],
    updated: [],
    deletedIds: [],
  });

  // Assigning `scAddr` (as after `bindScAddrs`) is ignored when `ignoreScAddr: true`, but detected by default.
  link.scAddr = 42001;
  const afterBindProj = projectDocumentSemantics(doc);
  assert.deepEqual(computeSemanticDelta(afterToggleProj, afterBindProj, { ignoreScAddr: true }), {
    created: [],
    updated: [],
    deletedIds: [],
  });
  const defaultDelta = computeSemanticDelta(afterToggleProj, afterBindProj);
  assert.deepEqual(
    defaultDelta.updated.map((el) => el.id),
    [link.id],
  );
});

test('projectDocumentSemantics collects deduplicated valid memberContourIds across visual aliases and diffs contour membership', () => {
  const doc = createDocument();
  const c1 = createContour(doc, {
    systemIdtf: 'c1',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
  });
  const c2 = createContour(doc, {
    systemIdtf: 'c2',
    points: [
      { x: 200, y: 0 },
      { x: 300, y: 0 },
      { x: 300, y: 100 },
    ],
  });
  const langRu = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    parentId: NO_PARENT,
  });

  const beforeProj = projectDocumentSemantics(doc);
  assert.equal(beforeProj.elements.get(langRu.id)?.memberContourIds, undefined);

  // Adding a visual alias inside contour `c1` adds `c1` to `memberContourIds` and emits an `updated` delta.
  const aliasInC1 = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    visualAliasOfId: langRu.id,
    parentId: c1.id,
  });
  const afterC1Proj = projectDocumentSemantics(doc);
  assert.equal(afterC1Proj.elements.get(langRu.id)?.parentId, NO_PARENT);
  assert.deepEqual(afterC1Proj.elements.get(langRu.id)?.memberContourIds, [c1.id]);
  const deltaC1 = computeSemanticDelta(beforeProj, afterC1Proj);
  assert.deepEqual(
    deltaC1.updated.map((el) => el.id),
    [langRu.id],
  );

  // Adding a duplicate alias in the SAME contour `c1` and an alias with dangling parent must NOT emit a delta.
  createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    visualAliasOfId: aliasInC1.id,
    parentId: c1.id,
  });
  createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    visualAliasOfId: langRu.id,
    parentId: 'missing-contour',
  });
  const afterDupProj = projectDocumentSemantics(doc);
  assert.deepEqual(afterDupProj.elements.get(langRu.id)?.memberContourIds, [c1.id]);
  assert.deepEqual(computeSemanticDelta(afterC1Proj, afterDupProj), {
    created: [],
    updated: [],
    deletedIds: [],
  });

  // Adding an alias inside `c2` expands `memberContourIds` to `[c1.id, c2.id]`.
  createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    visualAliasOfId: langRu.id,
    parentId: c2.id,
  });
  const afterC2Proj = projectDocumentSemantics(doc);
  assert.deepEqual(afterC2Proj.elements.get(langRu.id)?.memberContourIds, [c1.id, c2.id]);
  assert.equal(computeSemanticDelta(afterDupProj, afterC2Proj).updated.length, 1);
});

test('DEFAULT_WORKSPACE_IDTF is valid and empty document projection produces empty reflexive delta', () => {
  assert.equal(DEFAULT_WORKSPACE_IDTF, 'ostis_studio_workspace');
  const emptyProj = projectDocumentSemantics(createDocument());
  assert.equal(emptyProj.elements.size, 0);
  assert.equal(emptyProj.canonicalIdByElementId.size, 0);
  assert.equal(emptyProj.busOwnerByBusId.size, 0);
  assert.deepEqual(computeSemanticDelta(emptyProj, emptyProj), {
    created: [],
    updated: [],
    deletedIds: [],
  });
});

test('projectDocumentSemantics merges contour + node with same systemIdtf, honors scAddr priority, and refines scType safely', () => {
  const doc = createDocument();
  const outer = createContour(doc, {
    systemIdtf: 'outer_domain',
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
    ],
  });
  const sharedContour = createContour(doc, {
    systemIdtf: 'shared_struct',
    mainIdtfs: { lang_ru: 'Структура' },
    points: [
      { x: 10, y: 10 },
      { x: 90, y: 10 },
      { x: 90, y: 90 },
    ],
  });
  // Node sharing the contour's systemIdtf collapses onto the contour, contributing scAddr, mainIdtfs, and memberContourIds.
  const proxyNode = createNode(doc, {
    scType: ScType.ConstNodeStructure.value,
    systemIdtf: 'shared_struct',
    mainIdtfs: { lang_en: 'Shared Struct' },
    parentId: outer.id,
  });
  proxyNode.scAddr = 5050;
  // Another node referencing the contour inside the contour itself must NOT add self-membership.
  const selfInnerProxy = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'shared_struct',
    parentId: sharedContour.id,
  });
  const pairToProxy = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: outer.id,
    endId: proxyNode.id,
  });

  // Unbound node appears before bound node with identical systemIdtf -> bound node wins as canonical.
  const unboundFirst = createNode(doc, {
    scType: ScType.Node.value,
    systemIdtf: 'concept_priority',
    parentId: outer.id,
  });
  const boundSecond = createNode(doc, {
    scType: ScType.VarNode.value,
    systemIdtf: 'concept_priority',
    parentId: NO_PARENT,
  });
  boundSecond.scAddr = 7070;
  const moreSpecificVar = createNode(doc, {
    scType: ScType.VarNodeRole.value,
    systemIdtf: 'concept_priority',
    parentId: outer.id,
  });

  // Unspecified Node refines to ConstNodeClass when merged with ConstNodeClass.
  const bareNode = createNode(doc, {
    scType: ScType.Node.value,
    systemIdtf: 'concept_refine',
    parentId: outer.id,
  });
  const rootSpecific = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_refine',
    parentId: NO_PARENT,
  });

  const proj = projectDocumentSemantics(doc);

  // Contour precedence over node with same systemIdtf
  assert.equal(proj.canonicalIdByElementId.get(proxyNode.id), sharedContour.id);
  assert.equal(proj.canonicalIdByElementId.get(selfInnerProxy.id), sharedContour.id);
  assert.equal(proj.elements.has(proxyNode.id), false);
  const projShared = proj.elements.get(sharedContour.id)!;
  assert.equal(projShared.kind, 'contour');
  assert.equal(projShared.scType, CONTOUR_SC_TYPE);
  assert.equal(projShared.scAddr, 5050);
  assert.deepEqual(projShared.mainIdtfs, { lang_ru: 'Структура', lang_en: 'Shared Struct' });
  assert.deepEqual(projShared.memberContourIds, [outer.id]);
  assert.deepEqual(projShared.visualAliasIds, [proxyNode.id, selfInnerProxy.id]);
  assert.equal(proj.elements.get(pairToProxy.id)?.endId, sharedContour.id);

  // Bound node wins over unbound node and refines VarNode -> VarNodeRole
  assert.equal(proj.canonicalIdByElementId.get(unboundFirst.id), boundSecond.id);
  assert.equal(proj.canonicalIdByElementId.get(moreSpecificVar.id), boundSecond.id);
  assert.equal(proj.elements.has(unboundFirst.id), false);
  const projBound = proj.elements.get(boundSecond.id)!;
  assert.equal(projBound.scAddr, 7070);
  assert.equal(projBound.scType, ScType.VarNodeRole.value);
  assert.equal(projBound.parentId, NO_PARENT);
  assert.deepEqual(projBound.memberContourIds, [outer.id]);

  // Bare Node refines to ConstNodeClass and root duplicate resets resolved parentId to NO_PARENT while keeping outer in memberContourIds
  const projRefine = proj.elements.get(bareNode.id)!;
  assert.equal(projRefine.scType, ScType.ConstNodeClass.value);
  assert.equal(projRefine.parentId, NO_PARENT);
  assert.deepEqual(projRefine.memberContourIds, [outer.id]);
  assert.equal(proj.canonicalIdByElementId.get(rootSpecific.id), bareNode.id);
});

test('computeSemanticDelta is independent of memberContourIds order and detects content and pair field diffs', () => {
  const buildOrderDoc = (firstContourFirst: boolean) => {
    const doc = createDocument();
    const c1 = createContour(doc, {
      systemIdtf: 'c1',
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 50, y: 50 },
      ],
    });
    const c2 = createContour(doc, {
      systemIdtf: 'c2',
      points: [
        { x: 100, y: 0 },
        { x: 150, y: 0 },
        { x: 150, y: 50 },
      ],
    });
    const canonical = createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'shared_node',
      parentId: NO_PARENT,
    });
    createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'shared_node',
      visualAliasOfId: canonical.id,
      parentId: firstContourFirst ? c1.id : c2.id,
    });
    createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'shared_node',
      visualAliasOfId: canonical.id,
      parentId: firstContourFirst ? c2.id : c1.id,
    });
    return { doc, canonical, c1, c2 };
  };

  const projAB = projectDocumentSemantics(buildOrderDoc(true).doc);
  const projBA = projectDocumentSemantics(buildOrderDoc(false).doc);
  assert.deepEqual(projAB.elements.get('3')?.memberContourIds, ['1', '2']);
  assert.deepEqual(projBA.elements.get('3')?.memberContourIds, ['2', '1']);
  assert.deepEqual(computeSemanticDelta(projAB, projBA), {
    created: [],
    updated: [],
    deletedIds: [],
  });

  // Content field diffs (`mimeType`, `fileName`, `data`) and pair field diffs (`beginId`, `endId`, `scType`)
  const doc = createDocument();
  const link = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'file_link',
    content: {
      kind: 'string',
      mimeType: 'text/plain',
      fileName: 'a.txt',
      visible: true,
      data: 'hello',
    },
  });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1' });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2' });
  const pair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: link.id, endId: n1.id });

  let prev = projectDocumentSemantics(doc);

  link.content.mimeType = 'text/markdown';
  let next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [link.id],
  );
  prev = next;

  link.content.fileName = 'b.md';
  next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [link.id],
  );
  prev = next;

  link.content.data = 'world';
  next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [link.id],
  );
  prev = next;

  pair.endId = n2.id;
  next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [pair.id],
  );
  prev = next;

  pair.beginId = n1.id;
  next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [pair.id],
  );
  prev = next;

  pair.scType = ScType.ConstCommonArc.value;
  next = projectDocumentSemantics(doc);
  assert.deepEqual(
    computeSemanticDelta(prev, next).updated.map((el) => el.id),
    [pair.id],
  );
});

test('C8: projectDocumentSemantics collapses non-link nodes with identical valid systemIdtf across contours', () => {
  const doc = createDocument();
  const c1 = createContour(doc, {
    systemIdtf: 'contour_a',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
  });
  const c2 = createContour(doc, {
    systemIdtf: 'contour_b',
    points: [
      { x: 200, y: 0 },
      { x: 300, y: 0 },
      { x: 300, y: 100 },
    ],
  });

  // Same valid `systemIdtf` in two contours (no explicit `visualAliasOfId`) + a third occurrence at root
  const nInC1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_threat',
    mainIdtfs: { lang_ru: 'Угроза' },
    parentId: c1.id,
  });
  const nInC2 = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_threat',
    mainIdtfs: { lang_en: 'Threat' },
    parentId: c2.id,
  });
  const nOther = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_asset',
    parentId: c2.id,
  });
  const busOnDup = createBus(doc, {
    ownerId: nInC2.id,
    parentId: c2.id,
    points: [
      { x: 210, y: 10 },
      { x: 210, y: 60 },
    ],
  });
  const pairFromDup = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: busOnDup.id,
    endId: nOther.id,
    parentId: c2.id,
  });

  // Links with identical `systemIdtf` must NOT be collapsed!
  const link1 = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'dup_link_idtf',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'A' },
    parentId: c1.id,
  });
  const link2 = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'dup_link_idtf',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'B' },
    parentId: c2.id,
  });

  const proj = projectDocumentSemantics(doc);
  assert.equal(proj.elements.has(nInC1.id), true);
  assert.equal(proj.elements.has(nInC2.id), false);
  assert.equal(proj.canonicalIdByElementId.get(nInC2.id), nInC1.id);
  assert.equal(proj.busOwnerByBusId.get(busOnDup.id), nInC1.id);
  assert.equal(proj.elements.get(pairFromDup.id)?.beginId, nInC1.id);

  const merged = proj.elements.get(nInC1.id)!;
  assert.equal(merged.scType, ScType.ConstNodeClass.value);
  assert.deepEqual(merged.mainIdtfs, { lang_ru: 'Угроза', lang_en: 'Threat' });
  assert.deepEqual(merged.memberContourIds, [c1.id, c2.id]);
  assert.deepEqual(merged.visualAliasIds, [nInC2.id]);

  // Links remain distinct
  assert.equal(proj.elements.has(link1.id), true);
  assert.equal(proj.elements.has(link2.id), true);
});
