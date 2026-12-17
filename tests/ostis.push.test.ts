/*
 * Comprehensive Phase 2.2 unit, integration, rollback, tombstone, and full round-trip tests
 * for `GraphPusher` + `GraphPuller` + `AuxAddrLedger` + `DocumentSessionStore`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair, NO_PARENT } from '../src/core/document.ts';
import {
  computeSemanticDelta,
  DEFAULT_WORKSPACE_IDTF,
  projectDocumentSemantics,
  type SemanticDocumentProjection,
} from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import { DocumentSessionStore } from '../src/input/documentSessionStore.ts';
import { AuxAddrLedger } from '../src/ostis/auxAddrLedger.ts';
import { GraphPuller } from '../src/ostis/graphPuller.ts';
import { GraphPusher } from '../src/ostis/graphPusher.ts';
import { KeynodeCache } from '../src/ostis/keynodeCache.ts';
import { ScServerError } from '../src/ostis/types.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';

const RECT_POINTS = [
  { x: 0, y: 0 },
  { x: 120, y: 0 },
  { x: 120, y: 80 },
  { x: 0, y: 80 },
];

const BUS_POINTS = [
  { x: 0, y: 0 },
  { x: 0, y: 80 },
];

function bindProjectionAddrs(
  doc: ReturnType<typeof createDocument>,
  assigned: ReadonlyMap<string, number>,
): SemanticDocumentProjection {
  for (const [id, addr] of assigned) {
    const el = doc.elements.get(id);
    if (el !== undefined) el.scAddr = addr;
  }
  return projectDocumentSemantics(doc);
}

/* ----------------------------------------------------- 1. Full Round-Trip with All 0.10 Features */

test('Full mock round-trip: ScgDocument -> GraphPusher -> MockScMemory -> GraphPuller -> ScgDocument (0% semantic loss)', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const pushLedger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, pushLedger);
  const puller = new GraphPuller(mem, keynodes);

  // Build rich SCg document covering:
  // - Cyrillic + English `nrel_main_idtf`
  // - Pre-existing KB keynode `lang_ru` reused at root + visual clone inside contour `c1`
  // - `ScgBus` attached to `nSys` (pairs connected to bus must remap to `nSys`)
  // - `~>` (ConstActualTempPosArc), `%>` (ConstFuzArc), `_->` (VarPermPosArc), `_x` (VarNode)
  // - `sc-link`s: `int`, integer-valued `real` ("5"), `string`, `url`, `data` (`image/png`)
  // - Pair-on-pair (`nrel_inclusion -> (nSys => nKb)`)
  // - Nested contour `c1` containing clone of `lang_ru`, `_x`, and `_->`
  const doc = createDocument();
  const nSys = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_ostis_system',
    mainIdtfs: { lang_ru: 'OSTIS-система', lang_en: 'OSTIS system' },
  });
  const nKb = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_knowledge_base',
    mainIdtfs: { lang_ru: 'База знаний' },
  });
  const nLangRoot = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
  });
  const nNrelInc = createNode(doc, {
    scType: ScType.ConstNodeNonRole.value,
    systemIdtf: 'nrel_inclusion',
  });

  // Bus on `nSys` (purely visual, must never appear in `sc-memory`)
  const bus = createBus(doc, { ownerId: nSys.id, points: BUS_POINTS });

  const linkInt = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'int', mimeType: 'content/term', fileName: '', visible: true, data: '123' },
  });
  const linkReal = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '5' },
  });
  const linkUrl = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
  });
  const linkPng = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'image/png', fileName: 'logo.png', visible: true, data: 'iVBORw0KGgo=' },
  });

  // Pairs on bus & pair-on-pair
  const pTemp = createPair(doc, { scType: ScType.ConstActualTempPosArc.value, beginId: bus.id, endId: nKb.id });
  const pFuz = createPair(doc, { scType: ScType.ConstFuzArc.value, beginId: nKb.id, endId: linkInt.id });
  const pInc = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: nSys.id, endId: nKb.id });
  const pIncAttr = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nNrelInc.id, endId: pInc.id });

  // Contour `c1` with visual clone of `lang_ru`, variable node `_x`, and variable arc `_->`
  const c1 = createContour(doc, {
    systemIdtf: 'demo_pattern_contour',
    mainIdtfs: { lang_ru: 'Шаблон' },
    points: RECT_POINTS,
  });
  const nLangClone = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'lang_ru',
    parentId: c1.id,
    visualAliasOfId: nLangRoot.id,
  });
  const nVarX = createNode(doc, {
    scType: ScType.VarNode.value,
    systemIdtf: '_x',
    parentId: c1.id,
  });
  const pVar = createPair(doc, {
    scType: ScType.VarPermPosArc.value,
    beginId: nLangClone.id,
    endId: nVarX.id,
    parentId: c1.id,
  });

  const pushedProj = projectDocumentSemantics(doc);
  assert.equal(pushedProj.elements.has(bus.id), false);
  assert.equal(pushedProj.elements.has(nLangClone.id), false);
  assert.deepEqual(pushedProj.elements.get(nLangRoot.id)?.memberContourIds, [c1.id]);

  // Pre-existing `lang_ru` addr must be reused!
  const existingLangRuAddr = await keynodes.findKeynode('lang_ru');
  assert.ok(existingLangRuAddr !== null && existingLangRuAddr > 0);

  const pushReport = await pusher.pushProjection(pushedProj);
  assert.equal(pushReport.workspaceIdtf, DEFAULT_WORKSPACE_IDTF);
  assert.equal(pushReport.warnings.length, 0);
  assert.equal(pushReport.assignedAddrs.get(nLangRoot.id), existingLangRuAddr);
  assert.equal(pushReport.assignedAddrs.size, pushedProj.elements.size);

  // Pull back from `ostis_studio_workspace` into a completely clean `DocumentSessionStore`!
  const pullLedger = new AuxAddrLedger();
  const pulled = await puller.pullStructure(DEFAULT_WORKSPACE_IDTF, { ledger: pullLedger });
  assert.equal(pulled.warnings.length, 0);

  const cleanStore = new DocumentSessionStore(createDocument());
  const applyRes = cleanStore.applyExternalDelta(pulled.delta, { recordInHistory: false });
  assert.equal(applyRes.warnings.length, 0);

  const roundTripProj = projectDocumentSemantics(cleanStore.getDocument());
  assert.equal(roundTripProj.elements.size, pushedProj.elements.size);

  // Match every canonical element by its `ScAddr` and assert 100% semantic parity!
  const byAddrRt = new Map([...roundTripProj.elements.values()].map((e) => [e.scAddr!, e]));
  for (const [id, orig] of pushedProj.elements) {
    const addr = pushReport.assignedAddrs.get(id)!;
    const rt = byAddrRt.get(addr);
    assert.ok(rt !== undefined, `Missing element "${id}" (addr ${addr}) after round-trip`);
    assert.equal(rt.kind, orig.kind);
    assert.equal(rt.scType, orig.scType);
    assert.equal(rt.systemIdtf, orig.systemIdtf);
    assert.deepEqual(rt.mainIdtfs, orig.mainIdtfs);

    if (orig.kind === 'pair') {
      assert.equal(roundTripProj.elements.get(rt.beginId!)?.scAddr, pushReport.assignedAddrs.get(orig.beginId!));
      assert.equal(roundTripProj.elements.get(rt.endId!)?.scAddr, pushReport.assignedAddrs.get(orig.endId!));
    }
    if (orig.kind === 'node' && orig.content !== undefined && orig.content.kind !== 'empty') {
      assert.equal(rt.content?.kind, orig.content.kind);
      assert.equal(rt.content?.data, orig.content.data);
      if (orig.content.kind === 'data' || orig.content.kind === 'url') {
        assert.equal(rt.content?.mimeType, orig.content.mimeType);
      }
    }
  }

  // Verify clone membership `c1 -> lang_ru` survived Push -> MockScMemory -> Pull!
  const pulledByAddr = new Map([...pulled.projection.elements.values()].map((e) => [e.scAddr!, e]));
  const pulledLang = pulledByAddr.get(existingLangRuAddr)!;
  const pulledC1 = pulledByAddr.get(pushReport.assignedAddrs.get(c1.id)!)!;
  assert.equal(pulledLang.parentId, NO_PARENT);
  assert.deepEqual(pulledLang.memberContourIds, [pulledC1.id]);
  assert.ok(pullLedger.getContourMembershipArc(pulledC1.id, pulledLang.id) !== undefined);

  // Verify `pTemp`, `pFuz`, `pIncAttr`, `pVar`, `linkReal`, `linkUrl`, `linkPng` all survived!
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(pTemp.id)!)?.scType, ScType.ConstActualTempPosArc.value);
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(pFuz.id)!)?.scType, ScType.ConstFuzArc.value);
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(pIncAttr.id)!)?.scType, ScType.ConstPermPosArc.value);
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(pVar.id)!)?.scType, ScType.VarPermPosArc.value);
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(linkReal.id)!)?.content?.data, '5');
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(linkUrl.id)!)?.content?.kind, 'url');
  assert.equal(byAddrRt.get(pushReport.assignedAddrs.get(linkPng.id)!)?.content?.mimeType, 'image/png');
});

/* ----------------------------------------------------- 2. Incremental Updates: mainIdtf, systemIdtf, contours, links */

test('GraphPusher.pushDelta: updates mainIdtf in-place (no duplicate links), moves between contours, updates format & systemIdtf', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);

  const doc = createDocument();
  const c1 = createContour(doc, { systemIdtf: 'c_one', points: RECT_POINTS });
  const n1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'node_orig',
    mainIdtfs: { lang_ru: 'Старое имя', lang_en: 'Old name' },
    parentId: c1.id,
  });
  const link = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'image/png', fileName: '', visible: true, data: 'AAAA' },
  });

  const proj0 = projectDocumentSemantics(doc);
  const rep0 = await pusher.pushProjection(proj0);
  const prevProj = bindProjectionAddrs(doc, rep0.assignedAddrs);

  const ruRecBefore = ledger.getMainIdtfRecord(n1.id, 'lang_ru')!;
  const enRecBefore = ledger.getMainIdtfRecord(n1.id, 'lang_en')!;
  const contourArcBefore = ledger.getContourMembershipArc(c1.id, n1.id)!;
  const sysRecBefore = ledger.getSystemIdtfRecord(n1.id)!;
  const fmtRecBefore = ledger.getFormatRecord(link.id)!;

  // Apply incremental edits:
  // 1) Edit `lang_ru` text (MUST update existing link in-place!)
  // 2) Delete `lang_en` (MUST erase old 4-tuple!)
  // 3) Rename `systemIdtf` from `node_orig` -> `node_renamed`
  // 4) Move `n1` from contour `c1` to top-level (`NO_PARENT`) — MUST delete contour arc ONLY, NOT `n1`!
  // 5) Change `link` from `image/png` -> `application/pdf` with new base64
  n1.mainIdtfs = { lang_ru: 'Новое имя' };
  n1.systemIdtf = 'node_renamed';
  n1.parentId = NO_PARENT;
  link.content = { kind: 'data', mimeType: 'application/pdf', fileName: '', visible: true, data: 'JVBERi0=' };

  const nextProj = projectDocumentSemantics(doc);
  const delta = computeSemanticDelta(prevProj, nextProj, { ignoreScAddr: true });
  const rep1 = await pusher.pushDelta(delta, nextProj, { previousProjection: prevProj });
  assert.equal(rep1.warnings.length, 0);

  // `n1` kept the exact same `ScAddr` (never erased!)
  assert.equal(mem.has(n1.scAddr!), true);
  // `lang_ru` link updated in-place at exact same `linkAddr`!
  assert.equal(ledger.getMainIdtfRecord(n1.id, 'lang_ru')?.linkAddr, ruRecBefore.linkAddr);
  const [ruContent] = await mem.getLinkContentsSettled([ruRecBefore.linkAddr]);
  assert.equal(ruContent?.ok && ruContent.value.value, 'Новое имя');
  // `lang_en` 4-tuple erased!
  assert.equal(ledger.getMainIdtfRecord(n1.id, 'lang_en'), undefined);
  assert.equal(mem.has(enRecBefore.linkAddr), false);
  // Old contour membership arc erased, workspace arc created!
  assert.equal(mem.has(contourArcBefore.arcAddr), false);
  assert.equal(ledger.getContourMembershipArc(c1.id, n1.id), undefined);
  assert.ok(ledger.getWorkspaceMembershipArc(DEFAULT_WORKSPACE_IDTF, n1.id) !== undefined);
  // Old system_idtf erased & invalidated, new one resolvable!
  assert.equal(mem.has(sysRecBefore.linkAddr), false);
  assert.equal(await keynodes.findKeynode('node_orig'), null);
  assert.equal(await keynodes.findKeynode('node_renamed'), n1.scAddr);
  // Old format_png arcs erased, new format_pdf created!
  assert.equal(mem.has(fmtRecBefore.commonArcAddr), false);
  assert.equal(ledger.getFormatRecord(link.id)?.formatIdtf, 'format_pdf');
});

/* ----------------------------------------------------- 3. Erase + Recreate + Reattach */

test('GraphPusher: erase+recreate+reattach on incompatible ScType change and pair endpoint reconnection', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  const doc = createDocument();
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'recreate_a' });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'recreate_b' });
  const n3 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'recreate_c' });
  const attr = createNode(doc, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_1' });
  const p1 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id });
  const pAttr = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: attr.id, endId: p1.id });

  const proj0 = projectDocumentSemantics(doc);
  const rep0 = await pusher.pushProjection(proj0);
  let syncedProj = bindProjectionAddrs(doc, rep0.assignedAddrs);
  const oldN1Addr = n1.scAddr!;
  const oldP1Addr = p1.scAddr!;
  const oldPAttrAddr = pAttr.scAddr!;

  // 1) Change `n1` type from `ConstNode` -> `ConstNodeClass`: MUST erase+recreate `n1`, `p1`, AND `pAttr`!
  n1.scType = ScType.ConstNodeClass.value;
  const proj1 = projectDocumentSemantics(doc);
  const delta1 = computeSemanticDelta(syncedProj, proj1, { ignoreScAddr: true });
  const rep1 = await pusher.pushDelta(delta1, proj1, { previousProjection: syncedProj });

  assert.equal(mem.has(oldN1Addr), false);
  assert.equal(mem.has(oldP1Addr), false);
  assert.equal(mem.has(oldPAttrAddr), false);
  const newN1Addr = rep1.assignedAddrs.get(n1.id)!;
  const newP1Addr = rep1.assignedAddrs.get(p1.id)!;
  const newPAttrAddr = rep1.assignedAddrs.get(pAttr.id)!;
  assert.ok(newN1Addr > 0 && newN1Addr !== oldN1Addr);
  assert.ok(newP1Addr > 0 && newP1Addr !== oldP1Addr);
  assert.ok(newPAttrAddr > 0 && newPAttrAddr !== oldPAttrAddr);
  assert.equal(mem.getType(newN1Addr).value, ScType.ConstNodeClass.value);
  syncedProj = bindProjectionAddrs(doc, rep1.assignedAddrs);

  // 2) Reconnect `p1.endId` from `n2` -> `n3` WITHOUT `previousProjection` (tests AFA endpoint verification!)
  p1.endId = n3.id;
  const proj2 = projectDocumentSemantics(doc);
  const rep2 = await pusher.pushProjection(proj2);
  const reconnectedP1 = rep2.assignedAddrs.get(p1.id)!;
  assert.ok(reconnectedP1 > 0 && reconnectedP1 !== newP1Addr);
  assert.equal(mem.has(newP1Addr), false);
  bindProjectionAddrs(doc, rep2.assignedAddrs);

  // Verify pulled workspace has `p1` connected to `n3` and `pAttr` still pointing to `p1`!
  const pulled = await puller.pullStructure(DEFAULT_WORKSPACE_IDTF);
  const byAddr = new Map([...pulled.projection.elements.values()].map((e) => [e.scAddr!, e]));
  const pulledP1 = byAddr.get(reconnectedP1)!;
  assert.equal(pulled.projection.elements.get(pulledP1.endId!)?.scAddr, n3.scAddr);
  const pulledPAttr = byAddr.get(rep2.assignedAddrs.get(pAttr.id)!)!;
  assert.equal(pulled.projection.elements.get(pulledPAttr.endId!)?.scAddr, reconnectedP1);
});

/* ----------------------------------------------------- 4. Undo Tombstones (`Ctrl+Z`) & External Deletion */

test('GraphPusher: handles Ctrl+Z resurrected tombstones and externally vanished ScAddrs cleanly', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);

  const doc = createDocument();
  const n1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'phoenix_node',
    mainIdtfs: { lang_ru: 'Феникс' },
  });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'external_victim' });

  const rep0 = await pusher.pushProjection(projectDocumentSemantics(doc));
  const synced0 = bindProjectionAddrs(doc, rep0.assignedAddrs);
  const deadAddr = n1.scAddr!;

  // Step 1: Delete `n1` and push delta -> `deadAddr` is erased and tombstoned in `ledger`!
  doc.elements.delete(n1.id);
  const projAfterDel = projectDocumentSemantics(doc);
  const delDelta = computeSemanticDelta(synced0, projAfterDel, { ignoreScAddr: true });
  await pusher.pushDelta(delDelta, projAfterDel, { previousProjection: synced0 });
  assert.equal(mem.has(deadAddr), false);
  assert.equal(ledger.isErased(deadAddr), true);

  // Step 2: Simulate `Ctrl+Z` (`RemoveElementCommand.undo()`) resurrecting `n1` WITH its dead `scAddr`!
  doc.elements.set(n1.id, { ...n1, scAddr: deadAddr });
  const projResurrected = projectDocumentSemantics(doc);
  const undoDelta = computeSemanticDelta(projAfterDel, projResurrected, { ignoreScAddr: true });
  const repUndo = await pusher.pushDelta(undoDelta, projResurrected, { previousProjection: projAfterDel });

  const freshAddr = repUndo.assignedAddrs.get(n1.id)!;
  assert.ok(freshAddr > 0 && freshAddr !== deadAddr, 'Resurrected element must get a brand new ScAddr');
  assert.equal(mem.has(freshAddr), true);
  assert.equal(await keynodes.findKeynode('phoenix_node'), freshAddr);

  // Step 3: Simulate external agent deleting `n2` directly in `sc-memory` (NOT in ledger tombstones)
  const victimOldAddr = n2.scAddr!;
  await mem.deleteElements([victimOldAddr]);
  assert.equal(mem.has(victimOldAddr), false);

  const repExternal = await pusher.pushProjection(bindProjectionAddrs(doc, repUndo.assignedAddrs));
  const victimNewAddr = repExternal.assignedAddrs.get(n2.id)!;
  assert.ok(victimNewAddr > 0 && victimNewAddr !== victimOldAddr);
  assert.ok(repExternal.warnings.some((w) => w.includes('no longer exists; recreating')));
});

/* ----------------------------------------------------- 5. Rollback on Partial Failure & Cyclic Pair Guard */

test('GraphPusher: rolls back createdThisTx on error without deleting reused KB keynodes or polluting ledger', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);

  // Pre-seed a link so we can trigger `setLinkContents` failure AFTER `createElements` creates new elements!
  const doc = createDocument();
  const existingLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v1' },
  });
  const rep0 = await pusher.pushProjection(projectDocumentSemantics(doc));
  const synced0 = bindProjectionAddrs(doc, rep0.assignedAddrs);
  const statsBefore = ledger.getStats();
  const kbSizeBefore = mem.size;

  // Add a brand-new node + reused pre-existing `lang_ru`, AND modify `existingLink`
  const langRuAddr = await keynodes.findKeynode('lang_ru');
  assert.ok(langRuAddr !== null && langRuAddr > 0);
  const newNode = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'rollback_temp_node',
    mainIdtfs: { lang_ru: 'Откатится' },
  });
  const reusedLang = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
  createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: reusedLang.id, endId: newNode.id });
  existingLink.content = { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v2' };

  const projFail = projectDocumentSemantics(doc);
  const failDelta = computeSemanticDelta(synced0, projFail, { ignoreScAddr: true });

  // Inject RPC error on `setLinkContents` (which runs right after `createElements`!)
  mem.failNextSetLinkContentsError = new ScServerError('RPC_ERROR', 'Simulated setLinkContents failure');

  await assert.rejects(
    () => pusher.pushDelta(failDelta, projFail, { previousProjection: synced0 }),
    (err: unknown) => err instanceof ScServerError && err.message.includes('Simulated setLinkContents failure'),
  );

  // Every newly created element MUST have been rolled back!
  assert.equal(mem.size, kbSizeBefore);
  // Pre-existing `lang_ru` MUST still be alive!
  assert.equal(mem.has(langRuAddr), true);
  // Ledger must NOT contain any phantom entries for `newNode`!
  assert.equal(ledger.getSystemIdtfRecord(newNode.id), undefined);
  assert.equal(ledger.getMainIdtfRecord(newNode.id, 'lang_ru'), undefined);
  assert.equal(ledger.getStats().systemIdtfRecords, statsBefore.systemIdtfRecords);

  // Double-failure (rollback itself fails) must throw rich ScServerError preserving original cause
  mem.failNextSetLinkContentsError = new ScServerError('RPC_ERROR', 'Primary push failure');
  mem.failNextDeleteElementsError = new ScServerError('TRANSPORT_CLOSED', 'Socket closed during rollback');
  await assert.rejects(
    () => pusher.pushDelta(failDelta, projFail, { previousProjection: synced0 }),
    (err: unknown) =>
      err instanceof ScServerError &&
      err.message.includes('Primary push failure') &&
      err.message.includes('rollback') &&
      err.cause instanceof ScServerError,
  );
});

test('GraphPusher: handles cyclic pair-on-pair dependencies, custom/empty workspaceIdtf, and pair-endpoint contour closure', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  // 1. Cyclic pairs `pA -> pB -> pA` are skipped with warnings instead of crashing
  const doc = createDocument();
  const pA = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: 'placeholder', endId: 'placeholder' });
  const pB = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: pA.id, endId: pA.id });
  pA.beginId = pB.id;
  pA.endId = pB.id;
  const repCyc = await pusher.pushProjection(projectDocumentSemantics(doc), { workspaceIdtf: '' });
  assert.equal(repCyc.warnings.filter((w) => w.includes('cyclic')).length, 2);
  assert.equal(repCyc.workspaceIdtf, undefined);

  // 2. Pair inside contour `c1` referencing top-level node `nOut` automatically adds `c1 -> nOut`!
  const doc2 = createDocument();
  const nOut = createNode(doc2, { scType: ScType.ConstNode.value, systemIdtf: 'outer_ref' });
  const c1 = createContour(doc2, { systemIdtf: 'self_contained_contour', points: RECT_POINTS });
  const nIn = createNode(doc2, { scType: ScType.ConstNode.value, systemIdtf: 'inner_node', parentId: c1.id });
  createPair(doc2, { scType: ScType.ConstPermPosArc.value, beginId: nIn.id, endId: nOut.id, parentId: c1.id });

  const rep2 = await pusher.pushProjection(projectDocumentSemantics(doc2), { workspaceIdtf: 'custom_ws' });
  assert.equal(rep2.workspaceIdtf, 'custom_ws');
  assert.ok(ledger.getContourMembershipArc(c1.id, nOut.id) !== undefined);

  // Pulling ONLY `self_contained_contour` directly MUST include `outer_ref` without dangling pairs!
  const pulledContour = await puller.pullStructure('self_contained_contour');
  assert.equal(pulledContour.warnings.length, 0);
  const idtfs = new Set([...pulledContour.projection.elements.values()].map((e) => e.systemIdtf));
  assert.equal(idtfs.has('outer_ref'), true);
  assert.equal(idtfs.has('inner_node'), true);
});

test('GraphPusher Pass-2 regressions: skips unchanged media link upload, cleans contour arc on pair delete, and recovers after mid-push stale-aux delete failure', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);

  // 1. Editing `mainIdtfs` on an existing binary `sc-link` must NOT re-upload its binary content!
  const doc = createDocument();
  const mediaLink = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    mainIdtfs: { lang_ru: 'Картинка 1' },
    content: { kind: 'data', mimeType: 'image/png', fileName: 'big.png', visible: true, data: 'A'.repeat(2048) },
  });
  const c1 = createContour(doc, { systemIdtf: 'c_pair_cleanup', points: RECT_POINTS });
  const nOut = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'root_peer' });
  const nIn = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'inside_peer', parentId: c1.id });
  const pCross = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: nIn.id,
    endId: nOut.id,
    parentId: c1.id,
  });

  const rep0 = await pusher.pushProjection(projectDocumentSemantics(doc));
  let synced = bindProjectionAddrs(doc, rep0.assignedAddrs);
  const crossArcBefore = ledger.getContourMembershipArc(c1.id, nOut.id)!;
  assert.ok(crossArcBefore !== undefined);

  // Edit ONLY `mainIdtfs` on `mediaLink`: `setLinkContents` should update ONLY the mainIdtf link, NOT `mediaLink.scAddr`!
  const updatedLinkAddrs: number[] = [];
  mediaLink.mainIdtfs = { lang_ru: 'Картинка 2' };
  const proj1 = projectDocumentSemantics(doc);
  await pusher.pushDelta(computeSemanticDelta(synced, proj1, { ignoreScAddr: true }), proj1, {
    previousProjection: synced,
    mutationHook: { onUpdatedLinkAddrs: (addrs) => updatedLinkAddrs.push(...addrs) },
  });
  assert.equal(updatedLinkAddrs.includes(mediaLink.scAddr!), false, 'Unchanged media sc-link must not be re-uploaded');
  assert.equal(updatedLinkAddrs.length, 1);
  synced = projectDocumentSemantics(doc);

  // 2. Deleting `pCross` inside `c1` must also clean up the pair-endpoint-closure arc `c1 -> nOut`!
  doc.elements.delete(pCross.id);
  const proj2 = projectDocumentSemantics(doc);
  await pusher.pushDelta(computeSemanticDelta(synced, proj2, { ignoreScAddr: true }), proj2, {
    previousProjection: synced,
  });
  assert.equal(mem.has(crossArcBefore.arcAddr), false, 'Stale contour membership arc for nOut must be erased');
  assert.equal(ledger.getContourMembershipArc(c1.id, nOut.id), undefined);
  assert.equal(mem.has(nOut.scAddr!), true, 'nOut itself must remain alive');
  synced = projectDocumentSemantics(doc);

  // 3. Stale-aux deletion succeeds, then `createElements` fails -> ledger must NOT retain dead format record, and retry succeeds!
  mediaLink.content = {
    kind: 'data',
    mimeType: 'application/pdf',
    fileName: 'doc.pdf',
    visible: true,
    data: 'JVBERi0=',
  };
  const proj3 = projectDocumentSemantics(doc);
  const delta3 = computeSemanticDelta(synced, proj3, { ignoreScAddr: true });
  mem.failNextCreateElementsError = new ScServerError('RPC_ERROR', 'Transient create failure');
  await assert.rejects(() => pusher.pushDelta(delta3, proj3, { previousProjection: synced }));
  // Dead `format_png` record must have been purged from ledger immediately after stale deletion!
  assert.equal(ledger.getFormatRecord(mediaLink.id), undefined);

  // Retry succeeds cleanly and attaches `format_pdf`!
  const repRetry = await pusher.pushDelta(delta3, proj3, { previousProjection: synced });
  assert.equal(repRetry.warnings.length, 0);
  assert.equal(ledger.getFormatRecord(mediaLink.id)?.formatIdtf, 'format_pdf');
});

test('GraphPusher review regressions: delete+recreate same systemIdtf, reused keynode safety on re-push, includeRootAsContour, delta contour closure, vanished multi-recreate, and delete rollback safety', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  // 1. Deleting `n1` and creating a distinct `n2` with the SAME `systemIdtf` in one `pushDelta` must delete first, then create cleanly
  const doc1 = createDocument();
  const n1 = createNode(doc1, { scType: ScType.ConstNode.value, systemIdtf: 'swap_idtf' });
  createNode(doc1, { scType: ScType.ConstNode.value, systemIdtf: 'keep_anchor' });
  const r0 = await pusher.pushProjection(projectDocumentSemantics(doc1));
  const p0 = bindProjectionAddrs(doc1, r0.assignedAddrs);
  const oldN1Addr = n1.scAddr!;

  doc1.elements.delete(n1.id);
  const n2 = createNode(doc1, { scType: ScType.ConstNodeClass.value, systemIdtf: 'swap_idtf' });
  assert.notEqual(n2.id, n1.id);
  const p1 = projectDocumentSemantics(doc1);
  const r1 = await pusher.pushDelta(computeSemanticDelta(p0, p1, { ignoreScAddr: true }), p1, {
    previousProjection: p0,
  });
  const newN2Addr = r1.assignedAddrs.get(n2.id)!;
  assert.ok(newN2Addr > 0 && newN2Addr !== oldN1Addr);
  assert.equal(mem.has(oldN1Addr), false);
  assert.equal(mem.getType(newN2Addr).value, ScType.ConstNodeClass.value);
  assert.equal(await keynodes.findKeynode('swap_idtf'), newN2Addr);

  // 2. Re-pushing a reused KB keynode (`lang_ru`) with a type mismatch (`ConstNode` vs `ConstNodeClass`) must NOT erase `lang_ru`,
  //    and re-pushing an exact-type reused keynode must NOT create duplicate `nrel_system_identifier` triples (even with an empty ledger!)
  const langRuAddr = (await keynodes.findKeynode('lang_ru'))!;
  const langEnAddr = (await keynodes.findKeynode('lang_en'))!;
  const doc2 = createDocument();
  const nLangMismatch = createNode(doc2, { scType: ScType.ConstNode.value, systemIdtf: 'lang_ru' });
  const nLangExact = createNode(doc2, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_en' });
  const ledger2 = new AuxAddrLedger();
  const pusher2 = new GraphPusher(mem, keynodes, ledger2);
  const rp1 = await pusher2.pushProjection(projectDocumentSemantics(doc2));
  const proj2 = bindProjectionAddrs(doc2, rp1.assignedAddrs);
  assert.equal(nLangMismatch.scAddr, langRuAddr);
  assert.equal(nLangExact.scAddr, langEnAddr);
  const sizeAfterReuse = mem.size;

  const rp2 = await pusher2.pushProjection(proj2);
  assert.equal(mem.has(langRuAddr), true, 'Reused KB keynode lang_ru must NOT be deleted on re-push');
  assert.equal(mem.size, sizeAfterReuse, 'Re-push of reused keynodes must not create duplicate nrel_system_identifier');
  assert.equal(rp2.assignedAddrs.size, 0);

  // Empty ledger re-push also avoids duplicating `nrel_system_identifier` on `lang_en`
  const emptyPusher = new GraphPusher(mem, keynodes, new AuxAddrLedger());
  await emptyPusher.pushProjection(
    {
      elements: new Map([[nLangExact.id, proj2.elements.get(nLangExact.id)!]]),
      canonicalIdByElementId: new Map([[nLangExact.id, nLangExact.id]]),
      busOwnerByBusId: new Map(),
    },
    { workspaceIdtf: '' },
  );
  assert.equal(mem.size, sizeAfterReuse);

  // 3. Duplicate non-aliased nodes with a pre-existing KB `systemIdtf` emit warning instead of creating duplicate `nrel_system_identifier`
  mem.seedKeynode('concept_dup_existing', ScType.ConstNodeClass);
  const docDup = createDocument();
  createNode(docDup, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_dup_existing' });
  const dupB = createNode(docDup, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_dup_existing' });
  const dupLedger = new AuxAddrLedger();
  const repDup = await new GraphPusher(mem, keynodes, dupLedger).pushProjection(projectDocumentSemantics(docDup), {
    workspaceIdtf: '',
  });
  assert.equal(dupLedger.getSystemIdtfRecord(dupB.id), undefined);
  assert.ok(repDup.warnings.some((w) => w.includes('duplicate systemIdtf')));

  // 4. `pullStructure(..., { includeRootAsContour: true, ledger })` followed by `pushProjection` preserves root contour children
  const rootStruct = mem.seedKeynode('ws_root_as_contour', ScType.ConstNodeStructure);
  const rootChild = mem.seedKeynode('ws_root_child', ScType.ConstNode);
  const rootArc = mem.seedEdge(ScType.ConstPermPosArc, rootStruct, rootChild);
  const rcLedger = new AuxAddrLedger();
  const pulledRoot = await puller.pullStructure('ws_root_as_contour', { includeRootAsContour: true, ledger: rcLedger });
  await new GraphPusher(mem, keynodes, rcLedger).pushProjection(pulledRoot.projection, {
    workspaceIdtf: 'ws_root_as_contour',
  });
  assert.equal(mem.has(rootArc), true);
  assert.equal((await puller.pullStructure('ws_root_as_contour')).projection.elements.size, 1);

  // 5. `pushDelta` adding a pair inside an existing contour referencing an outer node creates `c -> outer` membership arc
  const docDelta = createDocument();
  const cDelta = createContour(docDelta, { systemIdtf: 'c_delta_closure', points: RECT_POINTS });
  const nIn = createNode(docDelta, { scType: ScType.ConstNode.value, systemIdtf: 'in_delta', parentId: cDelta.id });
  const nOut = createNode(docDelta, { scType: ScType.ConstNode.value, systemIdtf: 'out_delta' });
  const deltaLedger = new AuxAddrLedger();
  const deltaPusher = new GraphPusher(mem, keynodes, deltaLedger);
  const dRep0 = await deltaPusher.pushProjection(projectDocumentSemantics(docDelta), { workspaceIdtf: 'ws_delta_c' });
  const dProj0 = bindProjectionAddrs(docDelta, dRep0.assignedAddrs);
  createPair(docDelta, { scType: ScType.ConstPermPosArc.value, beginId: nIn.id, endId: nOut.id, parentId: cDelta.id });
  const dProj1 = projectDocumentSemantics(docDelta);
  await deltaPusher.pushDelta(computeSemanticDelta(dProj0, dProj1, { ignoreScAddr: true }), dProj1, {
    previousProjection: dProj0,
    workspaceIdtf: 'ws_delta_c',
  });
  assert.ok(deltaLedger.getContourMembershipArc(cDelta.id, nOut.id) !== undefined);

  // 6. Simultaneous external contour vanish + node/pair/pair-on-pair type changes in one `pushDelta` recreates everything cleanly
  const docMulti = createDocument();
  const cM = createContour(docMulti, { systemIdtf: 'c_multi_recreate', points: RECT_POINTS });
  const m1 = createNode(docMulti, { scType: ScType.ConstNode.value, systemIdtf: 'm_n1', parentId: cM.id });
  const m2 = createNode(docMulti, { scType: ScType.ConstNode.value, systemIdtf: 'm_n2', parentId: cM.id });
  const mAttr = createNode(docMulti, { scType: ScType.ConstNodeRole.value, systemIdtf: 'rrel_multi' });
  const mp1 = createPair(docMulti, {
    scType: ScType.ConstPermPosArc.value,
    beginId: m1.id,
    endId: m2.id,
    parentId: cM.id,
  });
  const mpAttr = createPair(docMulti, {
    scType: ScType.ConstPermPosArc.value,
    beginId: mAttr.id,
    endId: mp1.id,
    parentId: cM.id,
  });
  const multiPusher = new GraphPusher(mem, keynodes, new AuxAddrLedger());
  const mRep0 = await multiPusher.pushProjection(projectDocumentSemantics(docMulti), { workspaceIdtf: 'ws_multi' });
  const mProj0 = bindProjectionAddrs(docMulti, mRep0.assignedAddrs);

  await mem.deleteElements([cM.scAddr!]);
  m1.scType = ScType.ConstNodeClass.value;
  mp1.scType = ScType.ConstActualTempPosArc.value;
  mpAttr.scType = ScType.VarPermPosArc.value;
  const mProj1 = projectDocumentSemantics(docMulti);
  const mRep1 = await multiPusher.pushDelta(computeSemanticDelta(mProj0, mProj1, { ignoreScAddr: true }), mProj1, {
    previousProjection: mProj0,
    workspaceIdtf: 'ws_multi',
  });
  assert.ok(
    mRep1.assignedAddrs.has(cM.id) &&
      mRep1.assignedAddrs.has(m1.id) &&
      mRep1.assignedAddrs.has(mp1.id) &&
      mRep1.assignedAddrs.has(mpAttr.id),
  );
  assert.equal((await puller.pullStructure('ws_multi')).projection.elements.size, 6);

  // 7. Failed `deleteElements` preserves `ledger` so retry erases all aux `mainIdtf` links without leaking orphans
  const docDel = createDocument();
  const nDel = createNode(docDel, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'del_retry_node',
    mainIdtfs: { lang_ru: 'Удалить повторно' },
  });
  const delLedger = new AuxAddrLedger();
  const delPusher = new GraphPusher(mem, keynodes, delLedger);
  const delRep0 = await delPusher.pushProjection(projectDocumentSemantics(docDel), { workspaceIdtf: 'ws_del_retry' });
  const delProj0 = bindProjectionAddrs(docDel, delRep0.assignedAddrs);
  const ruLinkAddr = delLedger.getMainIdtfRecord(nDel.id, 'lang_ru')!.linkAddr;

  docDel.elements.delete(nDel.id);
  const delProj1 = projectDocumentSemantics(docDel);
  const delDelta = computeSemanticDelta(delProj0, delProj1, { ignoreScAddr: true });
  mem.failNextDeleteElementsError = new ScServerError('TRANSPORT_CLOSED', 'Transient delete failure');
  await assert.rejects(() =>
    delPusher.pushDelta(delDelta, delProj1, { previousProjection: delProj0, workspaceIdtf: 'ws_del_retry' }),
  );
  assert.ok(
    delLedger.getMainIdtfRecord(nDel.id, 'lang_ru') !== undefined,
    'Ledger must stay intact on failed deleteElements',
  );

  await delPusher.pushDelta(delDelta, delProj1, { previousProjection: delProj0, workspaceIdtf: 'ws_del_retry' });
  assert.equal(mem.has(ruLinkAddr), false, 'Retry must erase mainIdtf link cleanly with zero orphans');
});
