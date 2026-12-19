/*
 * Comprehensive Phase 2.2 unit, integration, rollback, tombstone, and full round-trip tests
 * for `GraphPusher` + `GraphPuller` + `AuxAddrLedger` + `DocumentSessionStore`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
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
    // C13: compare `memberContourIds` mapped by `ScAddr` AFTER `applyExternalDelta`!
    const origContourAddrs = [...new Set([...(orig.memberContourIds ?? []), orig.parentId])]
      .filter((cid) => cid !== NO_PARENT)
      .map((cid) => pushReport.assignedAddrs.get(cid)!)
      .sort((a, b) => a - b);
    const rtContourAddrs = [...new Set([...(rt.memberContourIds ?? []), rt.parentId])]
      .filter((cid) => cid !== NO_PARENT)
      .map((cid) => roundTripProj.elements.get(cid)!.scAddr!)
      .sort((a, b) => a - b);
    assert.deepEqual(
      rtContourAddrs,
      origContourAddrs,
      `memberContourIds mismatch for "${id}" after applyExternalDelta`,
    );
  }

  // Verify clone membership `c1 -> lang_ru` survived Push -> MockScMemory -> Pull -> applyExternalDelta -> Push!
  const pulledByAddr = new Map([...pulled.projection.elements.values()].map((e) => [e.scAddr!, e]));
  const pulledLang = pulledByAddr.get(existingLangRuAddr)!;
  const pulledC1 = pulledByAddr.get(pushReport.assignedAddrs.get(c1.id)!)!;
  assert.equal(pulledLang.parentId, NO_PARENT);
  assert.deepEqual(pulledLang.memberContourIds, [pulledC1.id]);
  const c1LangArcBeforeRepush = pullLedger.getContourMembershipArc(pulledC1.id, pulledLang.id);
  assert.ok(c1LangArcBeforeRepush !== undefined);
  const rtLang = byAddrRt.get(existingLangRuAddr)!;
  const rtC1 = byAddrRt.get(pushReport.assignedAddrs.get(c1.id)!)!;
  assert.deepEqual(rtLang.memberContourIds, [rtC1.id]);

  // Re-pushing `roundTripProj` with `pullLedger` must NOT erase `c1 -> lang_ru`!
  await new GraphPusher(mem, keynodes, pullLedger).pushProjection(roundTripProj);
  assert.equal(mem.has(c1LangArcBeforeRepush.arcAddr), true, 'c1 -> lang_ru arc must survive round-trip re-push');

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
  // `lang_en` 4-tuple erased (old text gone even when freed ScAddr is immediately recycled)!
  assert.equal(ledger.getMainIdtfRecord(n1.id, 'lang_en'), undefined);
  assert.deepEqual(await mem.searchLinksByContents(['Old name']), [[]]);
  // Old contour membership arc erased, workspace arc created!
  assert.equal(ledger.getContourMembershipArc(c1.id, n1.id), undefined);
  assert.ok(ledger.getWorkspaceMembershipArc(DEFAULT_WORKSPACE_IDTF, n1.id) !== undefined);
  const pulledAfter = await new GraphPuller(mem, keynodes).pullStructure(DEFAULT_WORKSPACE_IDTF);
  const pulledN1 = [...pulledAfter.projection.elements.values()].find((e) => e.scAddr === n1.scAddr)!;
  assert.equal(pulledN1.parentId, NO_PARENT);
  assert.equal(pulledN1.memberContourIds, undefined);
  assert.deepEqual(pulledN1.mainIdtfs, { lang_ru: 'Новое имя' });
  // Old system_idtf erased & invalidated, new one resolvable!
  assert.equal(await keynodes.findKeynode('node_orig'), null);
  assert.equal(await keynodes.findKeynode('node_renamed'), n1.scAddr);
  // Old format_png arcs erased, new format_pdf created!
  assert.equal(ledger.getFormatRecord(link.id)?.formatIdtf, 'format_pdf');
  const pulledLink = [...pulledAfter.projection.elements.values()].find((e) => e.scAddr === link.scAddr)!;
  assert.equal(pulledLink.content?.mimeType, 'application/pdf');
  assert.ok(
    enRecBefore.linkAddr > 0 &&
      contourArcBefore.arcAddr > 0 &&
      sysRecBefore.linkAddr > 0 &&
      fmtRecBefore.commonArcAddr > 0,
  );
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
  assert.ok(freshAddr > 0, 'Resurrected element must be recreated with a valid ScAddr');
  assert.equal(mem.has(freshAddr), true);
  assert.equal(ledger.isErased(freshAddr), false, 'Recycled/fresh ScAddr must be unmarked from erasedAddrs (C1)');
  assert.equal(await keynodes.findKeynode('phoenix_node'), freshAddr);

  // Follow-up edit on resurrected node must update in-place without creating duplicate mainIdtf (C1)!
  const syncedAfterUndo = bindProjectionAddrs(doc, repUndo.assignedAddrs);
  doc.elements.get(n1.id)!.mainIdtfs = { lang_ru: 'Феникс 2' };
  const projAfterUndoEdit = projectDocumentSemantics(doc);
  await pusher.pushDelta(
    computeSemanticDelta(syncedAfterUndo, projAfterUndoEdit, { ignoreScAddr: true }),
    projAfterUndoEdit,
    {
      previousProjection: syncedAfterUndo,
    },
  );
  assert.deepEqual(await mem.searchLinksByContents(['Феникс']), [[]]);
  assert.equal((await mem.searchLinksByContents(['Феникс 2']))[0]?.length, 1);

  // Step 3: Simulate external agent deleting `n2` directly in `sc-memory` (NOT in ledger tombstones)
  const victimOldAddr = n2.scAddr!;
  await mem.deleteElements([victimOldAddr]);
  assert.equal(mem.has(victimOldAddr), false);

  const repExternal = await pusher.pushProjection(projectDocumentSemantics(doc));
  const victimNewAddr = repExternal.assignedAddrs.get(n2.id)!;
  assert.ok(victimNewAddr > 0);
  assert.equal(mem.has(victimNewAddr), true);
  assert.equal(ledger.isErased(victimNewAddr), false);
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

  // 3. C5 atomic ordering: `createElements` fails BEFORE deleting stale `format_png` ->
  //    both KB and `ledger` keep `format_png` intact, and retry succeeds cleanly attaching `format_pdf`!
  const pngFmtBefore = ledger.getFormatRecord(mediaLink.id)!;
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
  await assert.rejects(
    () => pusher.pushDelta(delta3, proj3, { previousProjection: synced }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'RPC_ERROR' && /Transient create failure/.test(err.message),
  );
  // Old `format_png` triple must still be alive in KB and intact in ledger when `createElements` fails!
  assert.equal(mem.has(pngFmtBefore.commonArcAddr), true);
  assert.equal(ledger.getFormatRecord(mediaLink.id)?.formatIdtf, 'format_png');

  // Retry succeeds cleanly, erases old `format_png`, and attaches `format_pdf`!
  const repRetry = await pusher.pushDelta(delta3, proj3, { previousProjection: synced });
  assert.equal(repRetry.warnings.length, 0);
  assert.equal(mem.has(pngFmtBefore.commonArcAddr), false);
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

  // 3. Duplicate non-link nodes with identical valid `systemIdtf` collapse cleanly in `projectDocumentSemantics` (C8),
  //    while duplicate links with an already-existing KB `systemIdtf` emit a warning without creating duplicate triples (C9)
  mem.seedKeynode('concept_dup_existing', ScType.ConstNodeClass);
  const docDup = createDocument();
  createNode(docDup, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_dup_existing' });
  createNode(docDup, { scType: ScType.ConstNodeClass.value, systemIdtf: 'concept_dup_existing' });
  const projDup = projectDocumentSemantics(docDup);
  assert.equal(projDup.elements.size, 1, 'C8: duplicate non-link nodes with identical systemIdtf must collapse');
  const dupLedger = new AuxAddrLedger();
  const repDup = await new GraphPusher(mem, keynodes, dupLedger).pushProjection(projDup, { workspaceIdtf: '' });
  assert.equal(repDup.warnings.length, 0);

  const docDupLinks = createDocument();
  const dupLink = createNode(docDupLinks, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'concept_dup_existing',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'L' },
  });
  const dupLinkLedger = new AuxAddrLedger();
  const repDupLink = await new GraphPusher(mem, keynodes, dupLinkLedger).pushProjection(
    projectDocumentSemantics(docDupLinks),
    { workspaceIdtf: '' },
  );
  assert.equal(dupLinkLedger.getSystemIdtfRecord(dupLink.id), undefined);
  assert.ok(repDupLink.warnings.some((w) => w.includes('already belongs') || w.includes('duplicate systemIdtf')));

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
  await assert.rejects(
    () => delPusher.pushDelta(delDelta, delProj1, { previousProjection: delProj0, workspaceIdtf: 'ws_del_retry' }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED' && /Transient delete failure/.test(err.message),
  );
  assert.ok(
    delLedger.getMainIdtfRecord(nDel.id, 'lang_ru') !== undefined,
    'Ledger must stay intact on failed deleteElements',
  );

  await delPusher.pushDelta(delDelta, delProj1, { previousProjection: delProj0, workspaceIdtf: 'ws_del_retry' });
  assert.equal(mem.has(ruLinkAddr), false, 'Retry must erase mainIdtf link cleanly with zero orphans');
});

/* ----------------------------------------------------- Phase 2.2 Red-Team Audit Regressions */

test('Audit regressions (C1, C11): recycled ScAddrs never poison erasedAddrs or delete innocent live KB elements', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  // C1 scenario 1: erase+recreate -> follow-up mainIdtf edit must NOT create duplicate nrel_main_idtf links!
  const doc = createDocument();
  const n1 = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'c1_node',
    mainIdtfs: { lang_ru: 'Узел 1' },
  });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c1_peer' });
  const p1 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id });

  const rep0 = await pusher.pushProjection(projectDocumentSemantics(doc), { workspaceIdtf: 'ws_c1' });
  let synced = bindProjectionAddrs(doc, rep0.assignedAddrs);

  n1.scType = ScType.ConstNodeClass.value;
  const proj1 = projectDocumentSemantics(doc);
  const rep1 = await pusher.pushDelta(computeSemanticDelta(synced, proj1, { ignoreScAddr: true }), proj1, {
    previousProjection: synced,
    workspaceIdtf: 'ws_c1',
  });
  synced = bindProjectionAddrs(doc, rep1.assignedAddrs);
  assert.equal(ledger.isErased(n1.scAddr!), false);
  assert.equal(ledger.isErased(p1.scAddr!), false);
  assert.equal(ledger.isErased(ledger.getMainIdtfRecord(n1.id, 'lang_ru')!.linkAddr), false);

  n1.mainIdtfs = { lang_ru: 'Узел 1 изменён' };
  const proj2 = projectDocumentSemantics(doc);
  await pusher.pushDelta(computeSemanticDelta(synced, proj2, { ignoreScAddr: true }), proj2, {
    previousProjection: synced,
    workspaceIdtf: 'ws_c1',
  });
  const pulled = await puller.pullStructure('ws_c1');
  const pulledN1 = [...pulled.projection.elements.values()].find((e) => e.systemIdtf === 'c1_node')!;
  assert.equal(pulledN1.mainIdtfs['lang_ru'], 'Узел 1 изменён');
  assert.deepEqual(await mem.searchLinksByContents(['Узел 1']), [[]]);

  // C1 scenario 2: 30-cycle create -> edit -> delete storm with 100% ScAddr recycling
  for (let i = 0; i < 30; i++) {
    const stormDoc = createDocument();
    const sn = createNode(stormDoc, {
      scType: ScType.ConstNode.value,
      systemIdtf: `storm_node_${i}`,
      mainIdtfs: { lang_ru: `Шторм ${i}` },
    });
    const sr0 = await pusher.pushProjection(projectDocumentSemantics(stormDoc), { workspaceIdtf: 'ws_c1_storm' });
    const sSynced0 = bindProjectionAddrs(stormDoc, sr0.assignedAddrs);
    assert.equal(ledger.isErased(sn.scAddr!), false);

    sn.mainIdtfs = { lang_ru: `Шторм ${i} обновлён` };
    const sProj1 = projectDocumentSemantics(stormDoc);
    await pusher.pushDelta(computeSemanticDelta(sSynced0, sProj1, { ignoreScAddr: true }), sProj1, {
      previousProjection: sSynced0,
      workspaceIdtf: 'ws_c1_storm',
    });
    const sSynced1 = projectDocumentSemantics(stormDoc);
    stormDoc.elements.delete(sn.id);
    const sProj2 = projectDocumentSemantics(stormDoc);
    await pusher.pushDelta(computeSemanticDelta(sSynced1, sProj2, { ignoreScAddr: true }), sProj2, {
      previousProjection: sSynced1,
      workspaceIdtf: 'ws_c1_storm',
    });
  }
  const stormPulled = await puller.pullStructure('ws_c1_storm');
  assert.equal(stormPulled.projection.elements.size, 0, '30-cycle storm must leave zero zombie elements');

  // C11: erased workspace arc addr recycled to an innocent live KB node must NEVER be deleted!
  const c11Doc = createDocument();
  const cn = createNode(c11Doc, { scType: ScType.ConstNode.value, systemIdtf: 'c11_node' });
  const c11Ledger = new AuxAddrLedger();
  const c11Pusher = new GraphPusher(mem, keynodes, c11Ledger);
  const c11Rep = await c11Pusher.pushProjection(projectDocumentSemantics(c11Doc), { workspaceIdtf: 'ws_c11' });
  const c11Synced = bindProjectionAddrs(c11Doc, c11Rep.assignedAddrs);
  const oldWsArc = c11Ledger.getWorkspaceMembershipArc('ws_c11', cn.id)!.arcAddr;

  await mem.deleteElements([oldWsArc]);
  c11Ledger.markErased([oldWsArc]);
  const innocentAddr = mem.seedNode(ScType.ConstNodeClass);
  assert.equal(innocentAddr, oldWsArc, 'Free-list must recycle exact erased arc addr to innocent node');

  await c11Pusher.pushProjection(c11Synced, { workspaceIdtf: 'ws_c11' });
  assert.equal(mem.has(innocentAddr), true, 'Innocent live KB node must NOT be erased by stale erased aux addr');
  assert.equal(mem.getType(innocentAddr).value, ScType.ConstNodeClass.value);
});

test('Audit regression (C2): reusedKeynodes and CORE_SYSTEM_KEYNODE_IDTFS (reused or pulled) are NEVER deleted or recreated', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  // Pre-existing KB keynode with an external arc to another KB node
  const kbAddr = mem.seedKeynode('rt_kb_protected', ScType.ConstNodeClass);
  const extNode = mem.seedNode(ScType.ConstNode);
  const extArc = mem.seedEdge(ScType.ConstPermPosArc, kbAddr, extNode);
  const langRuAddr = (await keynodes.findKeynode('lang_ru'))!;

  // Scenario 1 & 2: Reuse `rt_kb_protected` + `lang_ru`, change `scType` -> warn only (NO delete/recreate),
  // then delete from canvas -> ONLY remove workspace/contour arcs, NEVER delete KB node or external arc!
  const doc = createDocument();
  const nKb = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'rt_kb_protected' });
  const nLang = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
  const nLocal = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'session_local_node' });
  const pLocal = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nKb.id, endId: nLocal.id });

  const rep0 = await pusher.pushProjection(projectDocumentSemantics(doc), { workspaceIdtf: 'ws_c2' });
  let synced = bindProjectionAddrs(doc, rep0.assignedAddrs);
  const localAddr = nLocal.scAddr!;
  const wsArcKb = ledger.getWorkspaceMembershipArc('ws_c2', nKb.id)!.arcAddr;

  // Scenario 2: change `scType` on reused keynode -> MUST warn, NEVER erase `kbAddr` or `extArc`!
  nKb.scType = ScType.ConstNodeTuple.value;
  const projType = projectDocumentSemantics(doc);
  const repType = await pusher.pushDelta(computeSemanticDelta(synced, projType, { ignoreScAddr: true }), projType, {
    previousProjection: synced,
    workspaceIdtf: 'ws_c2',
  });
  assert.ok(repType.warnings.length > 0);
  assert.equal(mem.has(kbAddr), true);
  assert.equal(mem.getType(kbAddr).value, ScType.ConstNodeClass.value);
  assert.equal(mem.has(extArc), true, 'External arc of reused KB keynode must survive scType change');
  synced = projectDocumentSemantics(doc);

  // Scenario 1: delete `nKb`, `nLang`, `nLocal`, `pLocal` from canvas
  doc.elements.delete(pLocal.id);
  doc.elements.delete(nKb.id);
  doc.elements.delete(nLang.id);
  doc.elements.delete(nLocal.id);
  const projDel = projectDocumentSemantics(doc);
  await pusher.pushDelta(computeSemanticDelta(synced, projDel, { ignoreScAddr: true }), projDel, {
    previousProjection: synced,
    workspaceIdtf: 'ws_c2',
  });

  // `nLocal` (created in session) IS deleted; `kbAddr`, `extArc`, `langRuAddr` MUST stay alive, workspace arc removed!
  assert.equal(mem.has(localAddr), false);
  assert.equal(mem.has(kbAddr), true, 'Reused KB keynode must NOT be deleted on canvas removal');
  assert.equal(mem.has(extArc), true, 'External KB arc must survive canvas removal');
  assert.equal(mem.has(langRuAddr), true, 'lang_ru must NOT be deleted on canvas removal');
  assert.equal(mem.has(wsArcKb), false, 'Local workspace membership arc must be removed');
  assert.equal(await keynodes.findKeynode('rt_kb_protected'), kbAddr);
  assert.equal(await keynodes.findKeynode('lang_ru'), langRuAddr);

  // Scenario 3: `CORE_SYSTEM_KEYNODE_IDTFS` (`lang_ru`) pulled via `GraphPuller`, then deleted from canvas!
  const wsPullC2 = mem.seedKeynode('ws_c2_pulled', ScType.ConstNodeStructure);
  const wsPullArc = mem.seedEdge(ScType.ConstPermPosArc, wsPullC2, langRuAddr);
  const pullLedger = new AuxAddrLedger();
  const pulled = await puller.pullStructure('ws_c2_pulled', { ledger: pullLedger });
  const pulledLang = [...pulled.projection.elements.values()].find((e) => e.scAddr === langRuAddr)!;
  assert.ok(pulledLang !== undefined);

  const emptyProj: SemanticDocumentProjection = {
    elements: new Map(),
    canonicalIdByElementId: new Map(),
    busOwnerByBusId: new Map(),
  };
  await new GraphPusher(mem, keynodes, pullLedger).pushDelta(
    { created: [], updated: [], deletedIds: [pulledLang.id] },
    emptyProj,
    { previousProjection: pulled.projection, workspaceIdtf: 'ws_c2_pulled' },
  );
  assert.equal(mem.has(langRuAddr), true, 'Pulled core system keynode lang_ru must NOT be deleted');
  assert.equal(mem.has(wsPullArc), false, 'Local workspace arc of pulled core keynode must be removed');
  keynodes.invalidate('lang_ru');
  assert.equal(
    await keynodes.findKeynode('lang_ru'),
    langRuAddr,
    'nrel_system_identifier of lang_ru must remain intact',
  );
});

test('Audit regressions (C3, C4, C5, C6, C7): float32 underflow, wire idtf validation, atomic pre-delete guard, vanished mainIdtf link, and pair/contour memberContourIds', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);
  const puller = new GraphPuller(mem, keynodes);

  // C3 + C4: `1e-50` real link + `'__'` systemIdtf / mainIdtf lang must NOT crash GraphPusher!
  const docC34 = createDocument();
  createNode(docC34, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '1e-50' },
  });
  createNode(docC34, {
    scType: ScType.ConstNode.value,
    systemIdtf: '__',
    mainIdtfs: { __: 'bad lang', lang_ru: 'Ок' },
  });
  const repC34 = await pusher.pushProjection(projectDocumentSemantics(docC34), { workspaceIdtf: '' });
  assert.equal(repC34.assignedAddrs.size, 2);
  assert.ok(repC34.warnings.some((w) => w.includes('32-bit float')));
  assert.ok(repC34.warnings.some((w) => w.includes('invalid systemIdtf')));
  assert.ok(repC34.warnings.some((w) => w.includes('invalid mainIdtf language')));

  // C5: `keep` changing `scType` (`recreateIds`) + failing `createElements`/`setLinkContents` MUST leave `keep` alive in KB & ledger!
  const docC5 = createDocument();
  const keep = createNode(docC5, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'c5_keep_node',
    mainIdtfs: { lang_ru: 'Сохранить' },
  });
  const c5Link = createNode(docC5, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v1' },
  });
  const repC5a = await pusher.pushProjection(projectDocumentSemantics(docC5), { workspaceIdtf: 'ws_c5' });
  const syncedC5 = bindProjectionAddrs(docC5, repC5a.assignedAddrs);
  const oldKeepAddr = keep.scAddr!;
  assert.equal(await keynodes.findKeynode('c5_keep_node'), oldKeepAddr);

  keep.scType = ScType.ConstNodeClass.value;
  c5Link.content = { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v2' };
  const projC5Fail = projectDocumentSemantics(docC5);
  const deltaC5Fail = computeSemanticDelta(syncedC5, projC5Fail, { ignoreScAddr: true });

  mem.failNextSetLinkContentsError = new ScServerError('RPC_ERROR', 'Simulated C5 failure');
  await assert.rejects(
    () => pusher.pushDelta(deltaC5Fail, projC5Fail, { previousProjection: syncedC5, workspaceIdtf: 'ws_c5' }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'RPC_ERROR' && /Simulated C5 failure/.test(err.message),
  );
  assert.equal(mem.has(oldKeepAddr), true, 'C5: recreated node must stay alive when push fails');
  assert.equal(ledger.isErased(oldKeepAddr), false, 'C5: recreated node must NOT be marked erased on failed push');
  assert.ok(ledger.getMainIdtfRecord(keep.id, 'lang_ru') !== undefined, 'C5: ledger must stay intact on failed push');
  assert.equal(await keynodes.findKeynode('c5_keep_node'), oldKeepAddr);

  // C6: externally deleting `mainIdtf` link while owner node is alive -> editing mainIdtf recreates 4-tuple cleanly!
  const ruLinkBefore = ledger.getMainIdtfRecord(keep.id, 'lang_ru')!.linkAddr;
  await mem.deleteElements([ruLinkBefore]);
  keep.scType = ScType.ConstNode.value; // revert type change so keep stays in-place
  keep.mainIdtfs = { lang_ru: 'Обновлённое после внешнего удаления' };
  c5Link.content = { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v1' };
  const projC6 = projectDocumentSemantics(docC5);
  await pusher.pushDelta(computeSemanticDelta(syncedC5, projC6, { ignoreScAddr: true }), projC6, {
    previousProjection: syncedC5,
    workspaceIdtf: 'ws_c5',
  });
  const pulledC6 = await puller.pullStructure('ws_c5');
  const pulledKeep = [...pulledC6.projection.elements.values()].find((e) => e.scAddr === oldKeepAddr)!;
  assert.equal(pulledKeep.mainIdtfs['lang_ru'], 'Обновлённое после внешнего удаления');

  // C7: pair and nested contour in multiple contours preserve `memberContourIds` across Pull -> Push!
  const wsC7 = mem.seedKeynode('ws_c7', ScType.ConstNodeStructure);
  const c7a = mem.seedKeynode('c7_outer', ScType.ConstNodeStructure);
  const c7b = mem.seedKeynode('c7_second', ScType.ConstNodeStructure);
  const c7inner = mem.seedKeynode('c7_inner', ScType.ConstNodeStructure);
  const a7 = mem.seedNode(ScType.ConstNode);
  const b7 = mem.seedNode(ScType.ConstNode);
  const p7 = mem.seedEdge(ScType.ConstPermPosArc, a7, b7);
  const innerLeaf = mem.seedNode(ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, c7inner, innerLeaf);
  const c7aPairArc = mem.seedEdge(ScType.ConstPermPosArc, c7a, p7);
  const c7bPairArc = mem.seedEdge(ScType.ConstPermPosArc, c7b, p7);
  const c7aInnerArc = mem.seedEdge(ScType.ConstPermPosArc, c7a, c7inner);
  mem.seedEdge(ScType.ConstPermPosArc, c7a, a7);
  mem.seedEdge(ScType.ConstPermPosArc, c7a, b7);
  mem.seedEdge(ScType.ConstPermPosArc, c7b, a7);
  mem.seedEdge(ScType.ConstPermPosArc, c7b, b7);
  for (const addr of [c7a, c7b, c7inner, a7, b7, p7]) {
    mem.seedEdge(ScType.ConstPermPosArc, wsC7, addr);
  }
  const c7Ledger = new AuxAddrLedger();
  const pulledC7 = await puller.pullStructure('ws_c7', { ledger: c7Ledger });
  const pulledP7 = [...pulledC7.projection.elements.values()].find((e) => e.scAddr === p7)!;
  const pulledC7Inner = [...pulledC7.projection.elements.values()].find((e) => e.scAddr === c7inner)!;
  assert.equal(pulledP7.memberContourIds?.length, 2, 'C7: pulled pair must retain both memberContourIds');
  assert.equal(pulledC7Inner.memberContourIds?.length, 1, 'C7: pulled nested contour must retain memberContourIds');

  await new GraphPusher(mem, keynodes, c7Ledger).pushProjection(pulledC7.projection, { workspaceIdtf: 'ws_c7' });
  assert.equal(mem.has(c7aPairArc), true, 'C7: c7a -> pair arc must survive Pull -> Push');
  assert.equal(mem.has(c7bPairArc), true, 'C7: c7b -> pair arc must survive Pull -> Push');
  assert.equal(mem.has(c7aInnerArc), true, 'C7: c7a -> c7inner arc must survive Pull -> Push');
});

test('Audit regressions (C8, C9, C10, C12, C13): real multi-contour samples, systemIdtf conflicts, kind flip, concurrent push guard, and Pull->Apply->Push clones', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  // C8: real multi-contour samples (`infosec_kb.scs`, `infosec_templates.scs`, `infosec_structural_specification.gwf`)
  for (const samplePath of ['src/app/samples/infosec_kb.scs', 'src/app/samples/infosec_templates.scs']) {
    const doc = readScs(readFileSync(samplePath, 'utf8')).document;
    const proj = projectDocumentSemantics(doc);
    const ledger = new AuxAddrLedger();
    const wsName = `ws_c8_${samplePath.replace(/[^a-z0-9]/gi, '_')}`;
    const rep = await new GraphPusher(mem, keynodes, ledger).pushProjection(proj, { workspaceIdtf: wsName });
    assert.equal(
      rep.warnings.filter((w) => w.includes('duplicate systemIdtf')).length,
      0,
      `C8: ${samplePath} must push with zero duplicate systemIdtf warnings`,
    );
  }
  {
    const gwfDoc = readGwf(readFileSync('src/app/samples/infosec_structural_specification.gwf')).document;
    const proj = projectDocumentSemantics(gwfDoc);
    const rep = await new GraphPusher(mem, keynodes, new AuxAddrLedger()).pushProjection(proj, {
      workspaceIdtf: 'ws_c8_gwf',
    });
    assert.equal(rep.warnings.filter((w) => w.includes('duplicate systemIdtf')).length, 0);
  }

  // C9: link/pair/rename/reusedKeynode must NOT create duplicate `nrel_system_identifier` triples!
  const ledgerC9 = new AuxAddrLedger();
  const pusherC9 = new GraphPusher(mem, keynodes, ledgerC9);
  const langRuAddr = (await keynodes.findKeynode('lang_ru'))!;
  const docC9 = createDocument();
  const linkC9 = createNode(docC9, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'lang_ru',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'hello' },
  });
  const a9 = createNode(docC9, { scType: ScType.ConstNode.value, systemIdtf: 'c9_plain_node' });
  const b9 = createNode(docC9, { scType: ScType.ConstNode.value });
  createPair(docC9, { scType: ScType.ConstPermPosArc.value, beginId: a9.id, endId: b9.id, systemIdtf: 'lang_ru' });
  const reused9 = createNode(docC9, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });

  const repC9a = await pusherC9.pushProjection(projectDocumentSemantics(docC9), { workspaceIdtf: 'ws_c9' });
  assert.ok(repC9a.warnings.length >= 2, 'C9: link and pair using occupied systemIdtf lang_ru must emit warnings');
  assert.equal(
    (await mem.searchLinksByContents(['lang_ru']))[0]?.length,
    1,
    'C9: must remain exactly 1 lang_ru idtf link',
  );

  const syncedC9 = bindProjectionAddrs(docC9, repC9a.assignedAddrs);
  a9.systemIdtf = 'lang_ru'; // rename ordinary node into occupied KB systemIdtf
  reused9.systemIdtf = 'renamed_lang_ru_illegal'; // rename reusedKeynode
  const projC9b = projectDocumentSemantics(docC9);
  const repC9b = await pusherC9.pushDelta(computeSemanticDelta(syncedC9, projC9b, { ignoreScAddr: true }), projC9b, {
    previousProjection: syncedC9,
    workspaceIdtf: 'ws_c9',
  });
  assert.ok(repC9b.warnings.length >= 2);
  assert.equal((await mem.searchLinksByContents(['lang_ru']))[0]?.length, 1);
  assert.deepEqual(await mem.searchLinksByContents(['renamed_lang_ru_illegal']), [[]]);
  assert.equal(await keynodes.findKeynode('lang_ru'), langRuAddr);
  assert.ok(linkC9.id.length > 0);

  // C10: kind flip (`node` -> `contour`) with same element id must delete old node and create new contour!
  const ledgerC10 = new AuxAddrLedger();
  const pusherC10 = new GraphPusher(mem, keynodes, ledgerC10);
  const prevDoc10 = createDocument();
  const prevNode10 = createNode(prevDoc10, { scType: ScType.ConstNodeStructure.value, systemIdtf: 'c10_flip_idtf' });
  const rep10a = await pusherC10.pushProjection(projectDocumentSemantics(prevDoc10), { workspaceIdtf: 'ws_c10' });
  const synced10 = bindProjectionAddrs(prevDoc10, rep10a.assignedAddrs);
  const oldFlipAddr = prevNode10.scAddr!;

  const nextDoc10 = createDocument();
  const nextContour10 = createContour(nextDoc10, { systemIdtf: 'c10_flip_idtf', points: RECT_POINTS });
  assert.equal(nextContour10.id, prevNode10.id);
  const proj10b = projectDocumentSemantics(nextDoc10);
  const delta10 = computeSemanticDelta(synced10, proj10b, { ignoreScAddr: true });
  const rep10b = await pusherC10.pushDelta(delta10, proj10b, {
    previousProjection: synced10,
    workspaceIdtf: 'ws_c10',
  });
  const newFlipAddr = rep10b.assignedAddrs.get(nextContour10.id)!;
  assert.ok(newFlipAddr > 0, 'C10: flipped contour must be created and assigned a ScAddr');
  assert.equal(mem.has(oldFlipAddr), false);
  assert.equal(await keynodes.findKeynode('c10_flip_idtf'), newFlipAddr);

  // C12: concurrent `Promise.all([pushProjection, pushProjection])` must reject reentrant call and create ZERO duplicates!
  const ledgerC12 = new AuxAddrLedger();
  const pusherC12 = new GraphPusher(mem, keynodes, ledgerC12);
  const docC12 = createDocument();
  createNode(docC12, { scType: ScType.ConstNode.value, mainIdtfs: { lang_ru: 'Анонимный C12' } });
  const projC12 = projectDocumentSemantics(docC12);
  const settledC12 = await Promise.allSettled([
    pusherC12.pushProjection(projC12, { workspaceIdtf: 'ws_c12' }),
    pusherC12.pushProjection(projC12, { workspaceIdtf: 'ws_c12' }),
  ]);
  assert.equal(settledC12.filter((r) => r.status === 'fulfilled').length, 1);
  const rejectedC12 = settledC12.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.ok(rejectedC12.reason instanceof ScServerError && rejectedC12.reason.code === 'VALIDATION_ERROR');
  assert.equal((await puller.pullStructure('ws_c12')).projection.elements.size, 1);

  // C13: Pull -> DocumentSessionStore.applyExternalDelta -> projectDocumentSemantics -> Push keeps `c1 -> sharedNode` alive!
  const wsC13 = mem.seedKeynode('ws_c13', ScType.ConstNodeStructure);
  const c13 = mem.seedKeynode('c13_contour', ScType.ConstNodeStructure);
  const shared13 = mem.seedKeynode('c13_shared_node', ScType.ConstNode);
  const c13Arc = mem.seedEdge(ScType.ConstPermPosArc, c13, shared13);
  mem.seedEdge(ScType.ConstPermPosArc, wsC13, c13);
  mem.seedEdge(ScType.ConstPermPosArc, wsC13, shared13);

  const ledgerC13 = new AuxAddrLedger();
  const pulledC13 = await puller.pullStructure('ws_c13', { ledger: ledgerC13 });
  const storeC13 = new DocumentSessionStore(createDocument());
  storeC13.applyExternalDelta(pulledC13.delta, { recordInHistory: false });
  const rtProj13 = projectDocumentSemantics(storeC13.getDocument());
  const rtShared13 = [...rtProj13.elements.values()].find((e) => e.scAddr === shared13)!;
  const rtContour13 = [...rtProj13.elements.values()].find((e) => e.scAddr === c13)!;
  assert.deepEqual(rtShared13.memberContourIds, [rtContour13.id]);

  await new GraphPusher(mem, keynodes, ledgerC13).pushProjection(rtProj13, { workspaceIdtf: 'ws_c13' });
  assert.equal(mem.has(c13Arc), true, 'C13: c13 -> sharedNode arc must NOT be erased after Pull->Apply->Push');
});

test('Audit regressions (M6, M14, M17): undirected CommonEdge swap, multi-lang shared mainIdtf link, and throwing mutationHook isolation', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  // M6: undirected `ConstCommonEdge` (`<=>`) with swapped endpoints `(B, A)` must NOT be erased/recreated!
  const ledgerM6 = new AuxAddrLedger();
  const pusherM6 = new GraphPusher(mem, keynodes, ledgerM6);
  const docM6 = createDocument();
  const a6 = createNode(docM6, { scType: ScType.ConstNode.value, systemIdtf: 'm6_a' });
  const b6 = createNode(docM6, { scType: ScType.ConstNode.value, systemIdtf: 'm6_b' });
  const edge6 = createPair(docM6, { scType: ScType.ConstCommonEdge.value, beginId: a6.id, endId: b6.id });

  const repM6a = await pusherM6.pushProjection(projectDocumentSemantics(docM6), { workspaceIdtf: 'ws_m6' });
  const syncedM6 = bindProjectionAddrs(docM6, repM6a.assignedAddrs);
  const origEdgeAddr = edge6.scAddr!;

  // Swap `(A, B) -> (B, A)` and test BOTH with `previousProjection` (pushDelta) and without (`pushProjection` AFA path)!
  edge6.beginId = b6.id;
  edge6.endId = a6.id;
  const projM6Swapped = projectDocumentSemantics(docM6);
  const repM6Delta = await pusherM6.pushDelta(
    computeSemanticDelta(syncedM6, projM6Swapped, { ignoreScAddr: true }),
    projM6Swapped,
    { previousProjection: syncedM6, workspaceIdtf: 'ws_m6' },
  );
  assert.equal(repM6Delta.assignedAddrs.has(edge6.id), false, 'M6: CommonEdge swap must not recreate with prevProj');
  assert.equal(mem.has(origEdgeAddr), true);

  const repM6Full = await pusherM6.pushProjection(projM6Swapped, { workspaceIdtf: 'ws_m6' });
  assert.equal(repM6Full.assignedAddrs.has(edge6.id), false, 'M6: CommonEdge swap must not recreate via AFA');
  assert.equal(mem.has(origEdgeAddr), true);

  // M14: single `nrel_main_idtf` link tagged with BOTH `lang_ru` and `lang_en` — editing only `lang_ru` must NOT corrupt `lang_en`!
  const wsM14 = mem.seedKeynode('ws_m14', ScType.ConstNodeStructure);
  const nM14 = mem.seedKeynode('node_m14', ScType.ConstNodeClass);
  const nrelMain = (await keynodes.findKeynode('nrel_main_idtf'))!;
  const langRu = (await keynodes.findKeynode('lang_ru'))!;
  const langEn = (await keynodes.findKeynode('lang_en'))!;
  const sharedLink = mem.seedLink(ScType.ConstNodeLink, 'OSTIS', 'string');
  const commonArc = mem.seedEdge(ScType.ConstCommonArc, nM14, sharedLink);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, commonArc);
  mem.seedEdge(ScType.ConstPermPosArc, langRu, sharedLink);
  mem.seedEdge(ScType.ConstPermPosArc, langEn, sharedLink);
  mem.seedEdge(ScType.ConstPermPosArc, wsM14, nM14);

  const ledgerM14 = new AuxAddrLedger();
  const pulledM14 = await puller.pullStructure('ws_m14', { ledger: ledgerM14 });
  const storeM14 = new DocumentSessionStore(createDocument());
  storeM14.applyExternalDelta(pulledM14.delta, { recordInHistory: false });
  const prevProjM14 = projectDocumentSemantics(storeM14.getDocument());
  const localNM14 = [...storeM14.getDocument().elements.values()].find((e) => e.scAddr === nM14)!;
  assert.deepEqual(localNM14.mainIdtfs, { lang_ru: 'OSTIS', lang_en: 'OSTIS' });

  // Edit ONLY `lang_ru`
  localNM14.mainIdtfs = { lang_ru: 'ОСТИС', lang_en: 'OSTIS' };
  const nextProjM14 = projectDocumentSemantics(storeM14.getDocument());
  await new GraphPusher(mem, keynodes, ledgerM14).pushDelta(
    computeSemanticDelta(prevProjM14, nextProjM14, { ignoreScAddr: true }),
    nextProjM14,
    { previousProjection: prevProjM14, workspaceIdtf: 'ws_m14' },
  );
  const repulledM14 = await puller.pullStructure('ws_m14');
  const repulledNode = [...repulledM14.projection.elements.values()].find((e) => e.scAddr === nM14)!;
  assert.deepEqual(repulledNode.mainIdtfs, { lang_ru: 'ОСТИС', lang_en: 'OSTIS' });

  // M17: throwing `mutationHook` must NOT desync ledger/keynodes or trigger spurious rollback!
  const ledgerM17 = new AuxAddrLedger();
  const pusherM17 = new GraphPusher(mem, keynodes, ledgerM17);
  const docM17 = createDocument();
  const nM17 = createNode(docM17, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'm17_hook_node',
    mainIdtfs: { lang_ru: 'Хук 17' },
  });
  const rep17a = await pusherM17.pushProjection(projectDocumentSemantics(docM17), {
    workspaceIdtf: 'ws_m17',
    mutationHook: {
      onCreatedAddrs() {
        throw new Error('BOOM_CREATE_HOOK');
      },
    },
  });
  assert.ok(rep17a.assignedAddrs.has(nM17.id));
  assert.ok(rep17a.warnings.some((w) => w.includes('BOOM_CREATE_HOOK')));
  const synced17 = bindProjectionAddrs(docM17, rep17a.assignedAddrs);
  assert.equal(await keynodes.findKeynode('m17_hook_node'), nM17.scAddr);

  docM17.elements.delete(nM17.id);
  const proj17Del = projectDocumentSemantics(docM17);
  const rep17Del = await pusherM17.pushDelta(
    computeSemanticDelta(synced17, proj17Del, { ignoreScAddr: true }),
    proj17Del,
    {
      previousProjection: synced17,
      workspaceIdtf: 'ws_m17',
      mutationHook: {
        onDeletedAddrs() {
          throw new Error('BOOM_DELETE_HOOK');
        },
      },
    },
  );
  assert.ok(rep17Del.warnings.some((w) => w.includes('BOOM_DELETE_HOOK')));
  assert.equal(ledgerM17.getMainIdtfRecord(nM17.id, 'lang_ru'), undefined);
  assert.equal(await keynodes.findKeynode('m17_hook_node'), null);
});

test('Audit review regressions: M14 multi-target+multi-lang, C2 Delete->Undo->Delete & sysExposed, C5 staleAux atomicity, C6 recycled sc-link, C8 bound-merge, C9 unbound-delete, C13 clone demotion & contour-delete', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);
  const langRu = (await keynodes.findKeynode('lang_ru'))!;
  const langEn = (await keynodes.findKeynode('lang_en'))!;
  const nrelMain = (await keynodes.findKeynode('nrel_main_idtf'))!;
  const nrelSys = (await keynodes.findKeynode('nrel_system_identifier'))!;

  // 1. M14 (multi-target + multi-lang): n1 & n2 share ONE link L tagged with lang_ru + lang_en;
  //    editing ONLY n1.lang_ru must preserve n1.lang_en AND keep n2.{lang_ru, lang_en} intact!
  const wsM14Multi = mem.seedKeynode('ws_m14_multi', ScType.ConstNodeStructure);
  const n14a = mem.seedKeynode('node_m14_a', ScType.ConstNodeClass);
  const n14b = mem.seedKeynode('node_m14_b', ScType.ConstNodeClass);
  const sharedL = mem.seedLink(ScType.ConstNodeLink, 'SharedLabel', 'string');
  const caA = mem.seedEdge(ScType.ConstCommonArc, n14a, sharedL);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, caA);
  const caB = mem.seedEdge(ScType.ConstCommonArc, n14b, sharedL);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, caB);
  const langRuArc = mem.seedEdge(ScType.ConstPermPosArc, langRu, sharedL);
  const langEnArc = mem.seedEdge(ScType.ConstPermPosArc, langEn, sharedL);
  mem.seedEdge(ScType.ConstPermPosArc, wsM14Multi, n14a);
  mem.seedEdge(ScType.ConstPermPosArc, wsM14Multi, n14b);

  const ledger14 = new AuxAddrLedger();
  const pulled14 = await puller.pullStructure('ws_m14_multi', { ledger: ledger14 });
  const store14 = new DocumentSessionStore(createDocument());
  store14.applyExternalDelta(pulled14.delta, { recordInHistory: false });
  const prev14 = projectDocumentSemantics(store14.getDocument());
  const localA = [...store14.getDocument().elements.values()].find((e) => e.scAddr === n14a)!;
  localA.mainIdtfs = { lang_ru: 'Изменено А', lang_en: 'SharedLabel' };
  const next14 = projectDocumentSemantics(store14.getDocument());
  await new GraphPusher(mem, keynodes, ledger14).pushDelta(
    computeSemanticDelta(prev14, next14, { ignoreScAddr: true }),
    next14,
    { previousProjection: prev14, workspaceIdtf: 'ws_m14_multi' },
  );
  const repulled14 = await puller.pullStructure('ws_m14_multi');
  const repByAddr14 = new Map([...repulled14.projection.elements.values()].map((e) => [e.scAddr!, e]));
  assert.deepEqual(repByAddr14.get(n14a)?.mainIdtfs, { lang_ru: 'Изменено А', lang_en: 'SharedLabel' });
  assert.deepEqual(repByAddr14.get(n14b)?.mainIdtfs, { lang_ru: 'SharedLabel', lang_en: 'SharedLabel' });
  assert.equal(mem.has(sharedL) && mem.has(langRuArc) && mem.has(langEnArc), true);

  // 2. C2 (Delete -> Ctrl+Z -> Delete of reused KB keynode, plus sysExposed core keynode from pullNeighborhood)
  const kbAddr = mem.seedKeynode('kb_c2_undo_guard', ScType.ConstNodeClass);
  const kbPeer = mem.seedNode(ScType.ConstNode);
  const kbExtArc = mem.seedEdge(ScType.ConstPermPosArc, kbAddr, kbPeer);
  const ledgerC2 = new AuxAddrLedger();
  const pusherC2 = new GraphPusher(mem, keynodes, ledgerC2);
  const docC2 = createDocument();
  const nKb = createNode(docC2, { scType: ScType.ConstNodeClass.value, systemIdtf: 'kb_c2_undo_guard' });
  const rC2a = await pusherC2.pushProjection(projectDocumentSemantics(docC2), { workspaceIdtf: 'ws_c2_undo' });
  const sC2a = bindProjectionAddrs(docC2, rC2a.assignedAddrs);
  // First delete
  docC2.elements.delete(nKb.id);
  const pC2Del1 = projectDocumentSemantics(docC2);
  await pusherC2.pushDelta(computeSemanticDelta(sC2a, pC2Del1, { ignoreScAddr: true }), pC2Del1, {
    previousProjection: sC2a,
    workspaceIdtf: 'ws_c2_undo',
  });
  assert.equal(mem.has(kbAddr), true);
  // Ctrl+Z resurrect with live `kbAddr`, push, then delete a SECOND time!
  docC2.elements.set(nKb.id, { ...nKb, scAddr: kbAddr });
  const pC2Undo = projectDocumentSemantics(docC2);
  await pusherC2.pushDelta(computeSemanticDelta(pC2Del1, pC2Undo, { ignoreScAddr: true }), pC2Undo, {
    previousProjection: pC2Del1,
    workspaceIdtf: 'ws_c2_undo',
  });
  docC2.elements.delete(nKb.id);
  const pC2Del2 = projectDocumentSemantics(docC2);
  await pusherC2.pushDelta(computeSemanticDelta(pC2Undo, pC2Del2, { ignoreScAddr: true }), pC2Del2, {
    previousProjection: pC2Undo,
    workspaceIdtf: 'ws_c2_undo',
  });
  assert.equal(mem.has(kbAddr), true, 'C2: reused KB keynode must survive Delete -> Undo -> Delete');
  assert.equal(mem.has(kbExtArc), true);

  // Pull `nrel_system_identifier` where `sysExposed === true`, then delete from canvas -> MUST NOT erase nrel_system_identifier!
  const sysLedger = new AuxAddrLedger();
  const nbSys = await puller.pullNeighborhood('nrel_system_identifier', { maxEdges: 2, ledger: sysLedger });
  const pulledNrelSys = [...nbSys.projection.elements.values()].find((e) => e.scAddr === nrelSys)!;
  assert.ok(pulledNrelSys !== undefined);
  await new GraphPusher(mem, keynodes, sysLedger).pushDelta(
    { created: [], updated: [], deletedIds: [pulledNrelSys.id] },
    { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() },
    { previousProjection: nbSys.projection, workspaceIdtf: '' },
  );
  assert.equal(mem.has(nrelSys), true, 'C2: sysExposed pulled core keynode nrel_system_identifier must NOT be deleted');

  // 3. C5: failing `createElements` when `staleAuxToDelete` is non-empty (systemIdtf rename) must leave old triple intact!
  const ledgerC5 = new AuxAddrLedger();
  const pusherC5 = new GraphPusher(mem, keynodes, ledgerC5);
  const docC5 = createDocument();
  const nC5 = createNode(docC5, { scType: ScType.ConstNode.value, systemIdtf: 'old_c5_atomic_idtf' });
  const rC5a = await pusherC5.pushProjection(projectDocumentSemantics(docC5), { workspaceIdtf: 'ws_c5_atomic' });
  const sC5a = bindProjectionAddrs(docC5, rC5a.assignedAddrs);
  const oldSysLink = ledgerC5.getSystemIdtfRecord(nC5.id)!.linkAddr;
  nC5.systemIdtf = 'new_c5_atomic_idtf';
  const pC5b = projectDocumentSemantics(docC5);
  mem.failNextCreateElementsError = new ScServerError('RPC_ERROR', 'Simulated createElements failure');
  await assert.rejects(
    () =>
      pusherC5.pushDelta(computeSemanticDelta(sC5a, pC5b, { ignoreScAddr: true }), pC5b, {
        previousProjection: sC5a,
        workspaceIdtf: 'ws_c5_atomic',
      }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'RPC_ERROR' && /Simulated createElements failure/.test(err.message),
  );
  assert.equal(mem.has(oldSysLink), true, 'C5: old systemIdtf link must NOT be deleted before createElements succeeds');
  assert.equal(ledgerC5.getSystemIdtfRecord(nC5.id)?.idtf, 'old_c5_atomic_idtf');
  assert.equal(await keynodes.findKeynode('old_c5_atomic_idtf'), nC5.scAddr);

  // 4. C6: externally deleted `mainIdtf` link recycled into an unrelated live `sc-link` must NOT be overwritten!
  const ledgerC6 = new AuxAddrLedger();
  const pusherC6 = new GraphPusher(mem, keynodes, ledgerC6);
  const docC6 = createDocument();
  const nC6 = createNode(docC6, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'c6_recycle_node',
    mainIdtfs: { lang_ru: 'Оригинал' },
  });
  const rC6a = await pusherC6.pushProjection(projectDocumentSemantics(docC6), { workspaceIdtf: 'ws_c6_rec' });
  const sC6a = bindProjectionAddrs(docC6, rC6a.assignedAddrs);
  const oldMainLink = ledgerC6.getMainIdtfRecord(nC6.id, 'lang_ru')!.linkAddr;
  await mem.deleteElements([oldMainLink]);
  // Recycle the freed slot(s) into unrelated live sc-links
  const innocentLinks: number[] = [];
  while (!innocentLinks.includes(oldMainLink) && innocentLinks.length < 10) {
    innocentLinks.push(mem.seedLink(ScType.ConstNodeLink, 'DO_NOT_OVERWRITE', 'string'));
  }
  assert.equal(innocentLinks.includes(oldMainLink), true);

  nC6.mainIdtfs = { lang_ru: 'Новое имя' };
  const pC6b = projectDocumentSemantics(docC6);
  await pusherC6.pushDelta(computeSemanticDelta(sC6a, pC6b, { ignoreScAddr: true }), pC6b, {
    previousProjection: sC6a,
    workspaceIdtf: 'ws_c6_rec',
  });
  const [innocentOutcome] = await mem.getLinkContentsSettled([oldMainLink]);
  assert.equal(
    innocentOutcome?.ok ? innocentOutcome.value.value : undefined,
    'DO_NOT_OVERWRITE',
    'C6: recycled unrelated sc-link must NOT be overwritten',
  );
  const pulledC6 = await puller.pullStructure('ws_c6_rec');
  const pulledNC6 = [...pulledC6.projection.elements.values()].find((e) => e.scAddr === nC6.scAddr)!;
  assert.equal(pulledNC6.mainIdtfs['lang_ru'], 'Новое имя');

  // 5. C8 + Push: earlier unbound node renamed to match later bound node keeps bound `ScAddr` alive!
  const ledgerC8 = new AuxAddrLedger();
  const pusherC8 = new GraphPusher(mem, keynodes, ledgerC8);
  const docC8 = createDocument();
  const unboundFirst = createNode(docC8, { scType: ScType.ConstNode.value, systemIdtf: '' });
  const boundSecond = createNode(docC8, { scType: ScType.ConstNodeClass.value, systemIdtf: 'c8_bound_target' });
  // Push only `boundSecond` first (simulate `unboundFirst` added earlier locally before sync)
  const rC8a = await pusherC8.pushProjection(
    {
      elements: new Map([[boundSecond.id, projectDocumentSemantics(docC8).elements.get(boundSecond.id)!]]),
      canonicalIdByElementId: new Map([[boundSecond.id, boundSecond.id]]),
      busOwnerByBusId: new Map(),
    },
    { workspaceIdtf: 'ws_c8_merge' },
  );
  const boundAddr = rC8a.assignedAddrs.get(boundSecond.id)!;
  boundSecond.scAddr = boundAddr;
  const prevC8 = projectDocumentSemantics(docC8);
  unboundFirst.systemIdtf = 'c8_bound_target';
  const nextC8 = projectDocumentSemantics(docC8);
  assert.equal(
    nextC8.elements.has(boundSecond.id),
    true,
    'C8: bound node must stay canonical over unbound earlier node',
  );
  await pusherC8.pushDelta(computeSemanticDelta(prevC8, nextC8, { ignoreScAddr: true }), nextC8, {
    previousProjection: prevC8,
    workspaceIdtf: 'ws_c8_merge',
  });
  assert.equal(mem.has(boundAddr), true, 'C8: merging unbound node into bound node must NOT delete bound ScAddr');

  // 6. C9: deleting an unbound node carrying an occupied KB `systemIdtf` in same delta must NOT allow a link to duplicate it!
  mem.seedKeynode('kb_c9_occupied_idtf', ScType.ConstNodeClass);
  const docC9Prev = createDocument();
  const ghostNode = createNode(docC9Prev, { scType: ScType.ConstNode.value, systemIdtf: 'kb_c9_occupied_idtf' });
  const prevC9 = projectDocumentSemantics(docC9Prev);
  const docC9Next = createDocument();
  createNode(docC9Next, { scType: ScType.ConstNode.value }); // ensure distinct id from `ghostNode.id`
  const linkC9 = createNode(docC9Next, {
    scType: ScType.ConstNodeLink.value,
    systemIdtf: 'kb_c9_occupied_idtf',
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'L' },
  });
  const nextC9 = projectDocumentSemantics(docC9Next);
  const repC9 = await new GraphPusher(mem, keynodes, new AuxAddrLedger()).pushDelta(
    { created: [nextC9.elements.get(linkC9.id)!], updated: [], deletedIds: [ghostNode.id] },
    nextC9,
    { previousProjection: prevC9, workspaceIdtf: '' },
  );
  assert.ok(repC9.warnings.some((w) => w.includes('already belongs')));
  assert.equal((await mem.searchLinksByContents(['kb_c9_occupied_idtf']))[0]?.length, 1);

  // 7. C13: external delta demoting `scType` (`ConstNodeClass -> ConstNode`) must NOT be reverted by stale alias clone,
  //    AND deleting contour `c1` while updating node `memberContourIds` must NOT crash `SetParentCommand`!
  const store13 = new DocumentSessionStore(createDocument());
  store13.applyExternalDelta(
    {
      created: [
        {
          id: 'c1',
          kind: 'contour',
          scType: ScType.ConstNodeStructure.value,
          systemIdtf: 'c13_c',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 9001,
        },
        {
          id: 'n1',
          kind: 'node',
          scType: ScType.ConstNodeClass.value,
          systemIdtf: 'c13_n',
          mainIdtfs: {},
          parentId: NO_PARENT,
          memberContourIds: ['c1'],
          scAddr: 9002,
          content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
        },
      ],
      updated: [],
      deletedIds: [],
    },
    { recordInHistory: false },
  );
  // Demote scType to ConstNode while keeping c1 membership
  store13.applyExternalDelta(
    {
      created: [],
      updated: [
        {
          id: 'n1',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'c13_n',
          mainIdtfs: {},
          parentId: NO_PARENT,
          memberContourIds: ['c1'],
          scAddr: 9002,
          content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
        },
      ],
      deletedIds: [],
    },
    { recordInHistory: false },
  );
  assert.equal(
    projectDocumentSemantics(store13.getDocument()).elements.get('n1')?.scType,
    ScType.ConstNode.value,
    'C13+C8: stale visualAliasOfId clone must NOT revert canonical scType demotion',
  );
  // Simultaneously delete contour `c1` and clear `memberContourIds` on `n1` -> must NOT throw on SetParentCommand!
  store13.applyExternalDelta(
    {
      created: [],
      updated: [
        {
          id: 'n1',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'c13_n',
          mainIdtfs: {},
          parentId: NO_PARENT,
          scAddr: 9002,
          content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
        },
      ],
      deletedIds: ['c1'],
    },
    { recordInHistory: false },
  );
  assert.equal(store13.getDocument().elements.has('c1'), false);
  assert.equal(projectDocumentSemantics(store13.getDocument()).elements.get('n1')?.memberContourIds, undefined);
});

test('Regression M13: GraphPusher rejects invalid workspaceIdtf upfront with VALIDATION_ERROR and 0 RPCs', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const pusher = new GraphPusher(mem, keynodes, ledger);

  const doc = createDocument();
  createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'm13_valid_node' });
  const proj = projectDocumentSemantics(doc);

  const beforeRpc = { ...mem.rpcCounts };
  for (const badWs of ['bad workspace!', 'рабочая_структура', '__']) {
    await assert.rejects(
      () => pusher.pushProjection(proj, { workspaceIdtf: badWs }),
      (e: unknown) =>
        e instanceof ScServerError && e.code === 'VALIDATION_ERROR' && /Invalid workspaceIdtf/.test(e.message),
    );
    await assert.rejects(
      () =>
        pusher.pushDelta({ created: [...proj.elements.values()], updated: [], deletedIds: [] }, proj, {
          workspaceIdtf: badWs,
        }),
      (e: unknown) =>
        e instanceof ScServerError && e.code === 'VALIDATION_ERROR' && /Invalid workspaceIdtf/.test(e.message),
    );
  }
  assert.deepEqual(mem.rpcCounts, beforeRpc, 'Invalid workspaceIdtf must fail before any RPC');

  // Ensure pushInFlight mutex was released and a valid push still succeeds afterwards
  const okReport = await pusher.pushProjection(proj, { workspaceIdtf: 'valid_ws_m13' });
  assert.equal(okReport.workspaceIdtf, 'valid_ws_m13');
  assert.equal(okReport.assignedAddrs.size, 1);
});
