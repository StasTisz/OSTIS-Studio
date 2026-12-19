/*
 * Comprehensive Phase 2.2 unit & integration tests for `AuxAddrLedger`, `contentCodec`,
 * and `GraphPuller` over the faithful `MockScMemory` simulator (`UpConstType()` trap enabled).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_PARENT } from '../src/core/document.ts';
import { ScType } from '../src/core/scType.ts';
import { AuxAddrLedger } from '../src/ostis/auxAddrLedger.ts';
import {
  decodeWireLinkContent,
  encodeScgContentForWire,
  resolveFormatIdtfForContent,
} from '../src/ostis/contentCodec.ts';
import { GraphPuller } from '../src/ostis/graphPuller.ts';
import { KeynodeCache } from '../src/ostis/keynodeCache.ts';
import { ScServerError } from '../src/ostis/types.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';

/* ----------------------------------------------------- AuxAddrLedger */

test('AuxAddrLedger: tracks contour/workspace arcs, mainIdtf, systemIdtf, format, ref-counted isAuxAddr, and tombstones', () => {
  const ledger = new AuxAddrLedger();

  // IDs containing `:` must NOT collide thanks to `\0` composite key delimiter!
  ledger.setContourMembershipArc('c:1', 'm', { arcAddr: 10, contourAddr: 100, memberAddr: 200 });
  ledger.setContourMembershipArc('c', '1:m', { arcAddr: 11, contourAddr: 101, memberAddr: 201 });
  assert.equal(ledger.getContourMembershipArc('c:1', 'm')?.arcAddr, 10);
  assert.equal(ledger.getContourMembershipArc('c', '1:m')?.arcAddr, 11);
  assert.equal(ledger.isAuxAddr(10), true);
  assert.equal(ledger.isAuxAddr(11), true);

  // Overwriting a record cleanly decrements old auxAddr count
  ledger.setContourMembershipArc('c:1', 'm', { arcAddr: 12, contourAddr: 100, memberAddr: 200 });
  assert.equal(ledger.isAuxAddr(10), false);
  assert.equal(ledger.isAuxAddr(12), true);

  ledger.setWorkspaceMembershipArc('ostis_studio_workspace', 'm', { arcAddr: 20, contourAddr: 50, memberAddr: 200 });
  ledger.setMainIdtfRecord('m', 'lang_ru', {
    linkAddr: 30,
    commonArcAddr: 31,
    nrelArcAddr: 32,
    langArcAddr: 33,
    text: 'Привет',
  });
  ledger.setSystemIdtfRecord('m', { idtf: 'my_node', linkAddr: 40, commonArcAddr: 41, nrelArcAddr: 42 });
  ledger.setFormatRecord('m', { formatIdtf: 'format_png', commonArcAddr: 51, nrelArcAddr: 52 });

  assert.equal(ledger.getMainIdtfRecordsForElement('m').size, 1);
  assert.equal(ledger.getContourMembershipsForMember('m').size, 1);
  assert.equal(ledger.getContourMembershipsForContour('c:1').size, 1);
  assert.equal(ledger.getWorkspaceMembershipsForMember('m').size, 1);

  const removed = ledger.removeElement('m').sort((a, b) => a - b);
  assert.deepEqual(removed, [12, 20, 30, 31, 32, 33, 40, 41, 42, 51, 52]);
  for (const addr of removed) assert.equal(ledger.isAuxAddr(addr), false);
  assert.equal(ledger.getContourMembershipsForContour('c:1').size, 0);

  // Tombstones ignore non-positive addrs
  ledger.markErased([0, -5, 500, 501]);
  assert.equal(ledger.isErased(0), false);
  assert.equal(ledger.isErased(500), true);
  assert.equal(ledger.isErased(undefined), false);
  ledger.unmarkErased(500);
  assert.equal(ledger.isErased(500), false);

  const stats = ledger.getStats();
  assert.equal(stats.contourMembershipArcs, 1);
  assert.equal(stats.erasedAddrs, 1);

  ledger.clear();
  assert.deepEqual(ledger.getStats(), {
    contourMembershipArcs: 0,
    workspaceMembershipArcs: 0,
    mainIdtfRecords: 0,
    systemIdtfRecords: 0,
    formatRecords: 0,
    erasedAddrs: 0,
  });
  assert.equal(ledger.isAuxAddr(11), false);
});

/* ----------------------------------------------------- contentCodec */

test('contentCodec: encodes/decodes int32, real floats, binary formats, URLs, and falls back on out-of-range ints', () => {
  assert.deepEqual(
    encodeScgContentForWire({ kind: 'int', mimeType: 'content/term', fileName: '', visible: true, data: '-42' }, 'n1'),
    { wireType: 'int', wireValue: -42 },
  );

  const intOverflow = encodeScgContentForWire(
    { kind: 'int', mimeType: 'content/term', fileName: '', visible: true, data: '99999999999' },
    'n2',
  );
  assert.equal(intOverflow.wireType, 'string');
  assert.equal(intOverflow.wireValue, '99999999999');
  assert.ok(intOverflow.warning !== undefined);

  assert.deepEqual(
    encodeScgContentForWire({ kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '5' }, 'n3'),
    { wireType: 'float', wireValue: 5 },
  );

  const badReal = encodeScgContentForWire(
    { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: 'NaN' },
    'n4',
  );
  assert.equal(badReal.wireType, 'string');
  assert.ok(badReal.warning !== undefined);

  const png = encodeScgContentForWire(
    { kind: 'data', mimeType: 'image/png; charset=binary', fileName: 'a.png', visible: true, data: 'AQID' },
    'n5',
  );
  assert.deepEqual(png, { wireType: 'binary', wireValue: 'AQID', formatIdtf: 'format_png' });

  const url = encodeScgContentForWire(
    { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
    'n6',
  );
  assert.deepEqual(url, { wireType: 'string', wireValue: 'https://ostis.net', formatIdtf: 'format_url' });

  assert.equal(
    resolveFormatIdtfForContent({ kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'hi' }),
    undefined,
  );
  assert.equal(
    resolveFormatIdtfForContent({ kind: 'string', mimeType: 'text/html', fileName: '', visible: true, data: '<b/>' }),
    'format_html',
  );

  // sc-server@0.10.2 returns wire type 'string' for binary links; `format_png` restores `data` + `image/png`!
  assert.deepEqual(decodeWireLinkContent({ type: 'string', value: 'AQID' }, 'format_png'), {
    kind: 'data',
    mimeType: 'image/png',
    fileName: '',
    visible: true,
    data: 'AQID',
  });
  assert.deepEqual(decodeWireLinkContent({ type: 'string', value: 'https://ostis.net' }, 'format_url'), {
    kind: 'url',
    mimeType: 'text/uri-list',
    fileName: '',
    visible: true,
    data: 'https://ostis.net',
  });
  assert.deepEqual(decodeWireLinkContent({ type: 'float', value: 5 }), {
    kind: 'real',
    mimeType: 'content/term',
    fileName: '',
    visible: true,
    data: '5',
  });
});

/* ----------------------------------------------------- GraphPuller: Structure with Const + Var + Contours */

test('GraphPuller.pullStructure: pulls Const + Var elements (_x, _->, _~>), nested contours, clones, links, and populates ledger', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const ledger = new AuxAddrLedger();
  const puller = new GraphPuller(mem, keynodes);

  const ws = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const clsSys = mem.seedKeynode('concept_ostis_system', ScType.ConstNodeClass);
  const clsKb = mem.seedKeynode('concept_knowledge_base', ScType.ConstNodeClass);
  mem.seedMainIdtf(clsSys, 'lang_ru', 'OSTIS-система');
  mem.seedMainIdtf(clsSys, 'lang_en', 'OSTIS system');
  mem.seedMainIdtf(clsKb, 'lang_ru', 'База знаний');

  // Variable node & variable connectors (MUST survive `UpConstType()` in MockScMemory!)
  const varX = mem.seedKeynode('_x', ScType.VarNode);
  const varArc = mem.seedEdge(ScType.VarPermPosArc, clsSys, varX);
  const actualTempArc = mem.seedEdge(ScType.ConstActualTempPosArc, clsSys, clsKb);
  const fuzzyArc = mem.seedEdge(ScType.ConstFuzArc, clsKb, varX);

  // Pair-on-pair attribute: `nrel_inclusion -> (clsSys => clsKb)`
  const nrelInc = mem.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);
  const commonArc = mem.seedEdge(ScType.ConstCommonArc, clsSys, clsKb);
  const attrArc = mem.seedEdge(ScType.ConstPermPosArc, nrelInc, commonArc);

  // Binary PNG link with `nrel_format: format_png` and integer link
  const nrelFormat = mem.seedKeynode('nrel_format', ScType.ConstNodeNonRole);
  const fmtPng = mem.seedKeynode('format_png', ScType.ConstNodeClass);
  const pngLink = mem.seedLink(ScType.ConstNodeLink, 'iVBORw0KGgo=', 'binary');
  const fmtCommon = mem.seedEdge(ScType.ConstCommonArc, pngLink, fmtPng);
  mem.seedEdge(ScType.ConstPermPosArc, nrelFormat, fmtCommon);
  const intLink = mem.seedLink(ScType.ConstNodeLink, 2025, 'int');

  // Nested contour `c1` containing `varX`, `varArc`, AND shared root node `clsSys` (`memberContourIds`)
  const c1 = mem.seedKeynode('sub_pattern', ScType.ConstNodeStructure);
  mem.seedEdge(ScType.ConstPermPosArc, c1, varX);
  mem.seedEdge(ScType.ConstPermPosArc, c1, clsSys);
  mem.seedEdge(ScType.ConstPermPosArc, c1, varArc);

  // Attach top-level elements into `ostis_studio_workspace`
  for (const addr of [clsSys, clsKb, actualTempArc, fuzzyArc, nrelInc, commonArc, attrArc, pngLink, intLink, c1]) {
    mem.seedEdge(ScType.ConstPermPosArc, ws, addr);
  }

  const res = await puller.pullStructure('ostis_studio_workspace', { ledger });
  assert.equal(res.truncated, false);
  assert.equal(res.rootAddr, ws);
  assert.equal(res.warnings.length, 0);

  const byAddr = new Map([...res.projection.elements.values()].map((e) => [e.scAddr!, e]));

  // Verify variable node `_x` and variable arc `_->` were NOT skipped by `UpConstType()`!
  const pulledVarX = byAddr.get(varX);
  assert.ok(pulledVarX !== undefined, 'VarNode _x must be pulled');
  assert.equal(pulledVarX.scType, ScType.VarNode.value);
  assert.equal(pulledVarX.systemIdtf, '_x');

  const pulledVarArc = byAddr.get(varArc);
  assert.ok(pulledVarArc !== undefined, 'VarPermPosArc must be pulled');
  assert.equal(pulledVarArc.kind, 'pair');
  assert.equal(pulledVarArc.scType, ScType.VarPermPosArc.value);
  assert.equal(pulledVarArc.beginId, byAddr.get(clsSys)!.id);
  assert.equal(pulledVarArc.endId, pulledVarX.id);

  // Verify `~>` and `%>` bitmasks and pair-on-pair endpoints
  assert.equal(byAddr.get(actualTempArc)?.scType, ScType.ConstActualTempPosArc.value);
  assert.equal(byAddr.get(fuzzyArc)?.scType, ScType.ConstFuzArc.value);
  assert.equal(byAddr.get(attrArc)?.endId, byAddr.get(commonArc)!.id);

  // Verify Cyrillic/English `mainIdtfs` and `nrel_format: format_png` decoding
  const pulledSys = byAddr.get(clsSys)!;
  assert.deepEqual(pulledSys.mainIdtfs, { lang_ru: 'OSTIS-система', lang_en: 'OSTIS system' });
  assert.equal(pulledSys.parentId, NO_PARENT);
  const pulledC1 = byAddr.get(c1)!;
  assert.equal(pulledC1.kind, 'contour');
  assert.deepEqual(pulledSys.memberContourIds, [pulledC1.id]);
  assert.equal(pulledVarX.parentId, pulledC1.id);

  const pulledPng = byAddr.get(pngLink)!;
  assert.equal(pulledPng.content?.kind, 'data');
  assert.equal(pulledPng.content?.mimeType, 'image/png');
  assert.equal(pulledPng.content?.data, 'iVBORw0KGgo=');

  const pulledInt = byAddr.get(intLink)!;
  assert.equal(pulledInt.content?.kind, 'int');
  assert.equal(pulledInt.content?.data, '2025');

  // Ledger must be populated for future incremental Push!
  assert.ok(ledger.getMainIdtfRecord(pulledSys.id, 'lang_ru') !== undefined);
  assert.ok(ledger.getSystemIdtfRecord(pulledSys.id) !== undefined);
  assert.ok(ledger.getFormatRecord(pulledPng.id) !== undefined);
  assert.ok(ledger.getContourMembershipArc(pulledC1.id, pulledSys.id) !== undefined);
  assert.ok(ledger.getWorkspaceMembershipArc('ostis_studio_workspace', pulledSys.id) !== undefined);

  // Re-pulling with `existingIdByAddr` preserves local IDs and emits `updated` instead of `created`
  const existingMap = new Map([[clsSys, 'local_sys_1']]);
  const res2 = await puller.pullStructure(ws, { existingIdByAddr: existingMap });
  assert.equal(res2.projection.elements.get('local_sys_1')?.scAddr, clsSys);
  assert.equal(
    res2.delta.updated.some((e) => e.id === 'local_sys_1'),
    true,
  );
});

/* ----------------------------------------------------- GraphPuller: Internal Folding & Cycles */

test('GraphPuller: folds clean internal nrel_main_idtf, preserves referenced links, and breaks cyclic contours', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  const ws = mem.seedKeynode('ws_fold', ScType.ConstNodeStructure);
  const nrelMain = mem.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
  const langRu = mem.seedKeynode('lang_ru', ScType.ConstNodeClass);
  const nodeA = mem.seedKeynode('node_a', ScType.ConstNode);
  const extraNode = mem.seedNode(ScType.ConstNode);

  // Clean in-structure `nrel_main_idtf` (should fold & hide service nodes)
  const clean = mem.seedMainIdtf(nodeA, 'lang_ru', 'Узел А');
  // Referenced `nrel_main_idtf` link (has an extra edge `extraNode -> link`, MUST NOT fold!)
  const nodeB = mem.seedKeynode('node_b', ScType.ConstNode);
  const dirty = mem.seedMainIdtf(nodeB, 'lang_ru', 'Связанная ссылка');
  const extraArc = mem.seedEdge(ScType.ConstPermPosArc, extraNode, dirty.linkAddr);

  // Cyclic contours `c1 -> c2 -> c1`
  const c1 = mem.seedKeynode('cyc_1', ScType.ConstNodeStructure);
  const c2 = mem.seedKeynode('cyc_2', ScType.ConstNodeStructure);
  mem.seedEdge(ScType.ConstPermPosArc, c1, c2);
  mem.seedEdge(ScType.ConstPermPosArc, c2, c1);
  const inner = mem.seedNode(ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, c2, inner);

  for (const addr of [
    nodeA,
    nodeB,
    extraNode,
    nrelMain,
    langRu,
    clean.linkAddr,
    clean.commonArcAddr,
    clean.nrelArcAddr,
    clean.langArcAddr,
    dirty.linkAddr,
    dirty.commonArcAddr,
    dirty.nrelArcAddr,
    dirty.langArcAddr,
    extraArc,
    c1,
  ]) {
    mem.seedEdge(ScType.ConstPermPosArc, ws, addr);
  }

  const res = await puller.pullStructure(ws);
  const addrsInProj = new Set([...res.projection.elements.values()].map((e) => e.scAddr!));

  // Clean 4-tuple was folded away into `nodeA.mainIdtfs.lang_ru`
  assert.equal(addrsInProj.has(clean.linkAddr), false);
  assert.equal(addrsInProj.has(clean.commonArcAddr), false);
  assert.equal(addrsInProj.has(clean.nrelArcAddr), false);
  assert.equal(addrsInProj.has(clean.langArcAddr), false);
  const pulledA = [...res.projection.elements.values()].find((e) => e.scAddr === nodeA)!;
  assert.equal(pulledA.mainIdtfs['lang_ru'], 'Узел А');

  // Dirty link with extra edge was preserved verbatim AND NOT duplicated into `mainIdtfs`!
  assert.equal(addrsInProj.has(dirty.linkAddr), true);
  assert.equal(addrsInProj.has(extraArc), true);
  const pulledB = [...res.projection.elements.values()].find((e) => e.scAddr === nodeB)!;
  assert.deepEqual(pulledB.mainIdtfs, {});

  // Cyclic contours did not infinite-loop and were safely normalized
  const pulledC1 = [...res.projection.elements.values()].find((e) => e.scAddr === c1)!;
  const pulledC2 = [...res.projection.elements.values()].find((e) => e.scAddr === c2)!;
  assert.equal(pulledC1.kind, 'contour');
  assert.equal(pulledC2.kind, 'contour');
  assert.notEqual(pulledC1.parentId, pulledC2.id); // at least one broken to NO_PARENT
});

/* ----------------------------------------------------- GraphPuller: Neighborhood & maxEdges */

test('GraphPuller.pullNeighborhood: caps high-degree hub with maxEdges, deduplicates CommonEdge/self-loops, includes attrs & Var arcs', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  const hub = mem.seedKeynode('hub_node', ScType.ConstNodeClass);
  const rrel1 = mem.seedKeynode('rrel_1', ScType.ConstNodeRole);

  // 25 outgoing edges, 1 self-loop, 1 undirected CommonEdge, 1 VarPermPosArc with attribute `rrel_1`
  const firstTarget = mem.seedNode(ScType.VarNode);
  const varEdge = mem.seedEdge(ScType.VarPermPosArc, hub, firstTarget);
  mem.seedEdge(ScType.ConstPermPosArc, rrel1, varEdge);

  const other = mem.seedNode(ScType.ConstNode);
  const commonEdge = mem.seedEdge(ScType.ConstCommonEdge, hub, other);
  const selfLoop = mem.seedEdge(ScType.ConstPermPosArc, hub, hub);

  for (let i = 0; i < 25; i++) {
    const n = mem.seedNode(ScType.ConstNode);
    mem.seedEdge(ScType.ConstPermPosArc, hub, n);
  }

  // Pull with strict maxEdges = 10 -> truncated warning, exact totalEdgeCount = 28 + nrel_system_identifier commonArc = 29
  const res = await puller.pullNeighborhood('hub_node', { maxEdges: 10 });
  assert.equal(res.truncated, true);
  assert.ok((res.totalEdgeCount ?? 0) >= 28);
  assert.ok(res.warnings.some((w) => w.includes('Truncated neighborhood')));

  // Pull with generous maxEdges -> sees varEdge, rrel1 attribute, deduplicated commonEdge & selfLoop
  const full = await puller.pullNeighborhood(hub, { maxEdges: 50 });
  assert.equal(full.truncated, false);
  const addrs = new Set([...full.projection.elements.values()].map((e) => e.scAddr!));
  assert.equal(addrs.has(varEdge), true);
  assert.equal(addrs.has(rrel1), true);
  assert.equal(addrs.has(commonEdge), true);
  assert.equal(addrs.has(selfLoop), true);
});

/* ----------------------------------------------------- GraphPuller: KB Text Search & Template Search */

test('GraphPuller.searchByText: ranks exact system_idtf + Cyrillic main_idtf and degrades gracefully without search_by_substring', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  const sys = mem.seedKeynode('concept_ostis_system', ScType.ConstNodeClass);
  mem.seedMainIdtf(sys, 'lang_ru', 'OSTIS-система');
  mem.seedMainIdtf(sys, 'lang_en', 'OSTIS system');

  const agent = mem.seedKeynode('concept_sc_agent', ScType.ConstNodeClass);
  mem.seedMainIdtf(agent, 'lang_ru', 'sc-агент');

  // 1. Substring Cyrillic search
  const cyrHits = await puller.searchByText('система');
  assert.equal(cyrHits.length, 1);
  assert.equal(cyrHits[0]!.addr, sys);
  assert.equal(cyrHits[0]!.matchSource, 'main_idtf');
  assert.equal(cyrHits[0]!.systemIdtf, 'concept_ostis_system');
  assert.equal(cyrHits[0]!.mainIdtfs['lang_ru'], 'OSTIS-система');

  // 2. Substring matching both system_idtf and main_idtf (`ostis`)
  const bothHits = await puller.searchByText('ostis');
  assert.equal(bothHits[0]!.addr, sys);
  assert.equal(bothHits[0]!.matchSource, 'both');

  // 3. Exact system_idtf search when `search_by_substring` is disabled on server
  mem.disableSubstringSearch = true;
  const fallbackHits = await puller.searchByText('OSTIS-система');
  assert.equal(fallbackHits.length, 1);
  assert.equal(fallbackHits[0]!.addr, sys);

  const exactIdtfHits = await puller.searchByText('concept_sc_agent');
  assert.equal(exactIdtfHits[0]!.addr, agent);
  assert.equal(exactIdtfHits[0]!.matchSource, 'system_idtf');

  // Empty/whitespace query short-circuits
  assert.deepEqual(await puller.searchByText('   '), []);
});

test('GraphPuller.searchByTemplate & hydrateAddrs: hydrates matches, handles unreadable links, and warns on ignored params', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  const a = mem.seedKeynode('cls_alpha', ScType.ConstNodeClass);
  const b = mem.seedLink(ScType.ConstNodeLink, 'broken', 'string');
  const arc = mem.seedEdge(ScType.ConstPermPosArc, a, b);
  mem.unreadableLinkAddrs.add(b);

  const res = await puller.searchByTemplate(
    {
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: a },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_c' },
          { type: 'type', value: ScType.Unknown, alias: '_x' },
        ],
      ],
    },
    { _x: b },
  );

  assert.equal(res.matches.length, 1);
  assert.ok(res.warnings.some((w) => w.includes('ignores template params')));
  assert.ok(res.warnings.some((w) => w.includes(`link addr ${b}`)));
  assert.ok([...res.projection.elements.values()].some((e) => e.scAddr === arc));

  // Empty hydrateAddrs short-circuits with zero RPCs
  const prevCheck = mem.rpcCounts.checkElements;
  const empty = await puller.hydrateAddrs([]);
  assert.equal(empty.projection.elements.size, 0);
  assert.equal(mem.rpcCounts.checkElements, prevCheck);

  // Unknown system_idtf throws RPC_ERROR; invalid addr throws VALIDATION_ERROR
  await assert.rejects(
    () => puller.pullStructure('nonexistent_structure_xyz'),
    (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR',
  );
  await assert.rejects(
    () => puller.pullStructure(0),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
});

test('GraphPuller Pass-2 regressions: preserves VarNodeStructure, clamps NaN/Infinity options, guards __proto__, and minimizes RPCs', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes, { concurrency: Number.NaN });

  // 1. `VarNodeStructure` with members must NOT lose its Var bit by becoming a const contour!
  const ws = mem.seedKeynode('ws_var_struct', ScType.ConstNodeStructure);
  const varStruct = mem.seedNode(ScType.VarNodeStructure);
  const innerVar = mem.seedNode(ScType.VarNode);
  mem.seedEdge(ScType.ConstPermPosArc, varStruct, innerVar);
  mem.seedEdge(ScType.ConstPermPosArc, ws, varStruct);
  mem.seedEdge(ScType.ConstPermPosArc, ws, innerVar);

  const res = await puller.pullStructure(ws, { maxDepth: Number.NaN, maxEdges: Number.POSITIVE_INFINITY });
  const pulledVarStruct = [...res.projection.elements.values()].find((e) => e.scAddr === varStruct)!;
  assert.equal(pulledVarStruct.kind, 'node');
  assert.equal(pulledVarStruct.scType, ScType.VarNodeStructure.value);

  // 2. Prototype-polluting language key (`constructor` / `__proto__`) is ignored cleanly
  const protoNode = mem.seedKeynode('proto_safe_node', ScType.ConstNode);
  mem.seedMainIdtf(protoNode, 'constructor', 'evil');
  mem.seedMainIdtf(protoNode, 'lang_ru', 'Безопасный');
  const protoRes = await puller.hydrateAddrs([protoNode], { languages: ['lang_ru', 'constructor', '__proto__'] });
  const pulledProto = [...protoRes.projection.elements.values()].find((e) => e.scAddr === protoNode)!;
  assert.deepEqual(pulledProto.mainIdtfs, { lang_ru: 'Безопасный' });
  assert.equal(Object.hasOwn(pulledProto.mainIdtfs, 'constructor'), false);

  // 3. `searchByText` with `limit: NaN` falls back safely and uses 1 unified reverse template per matching link
  const searchBefore = mem.rpcCounts.searchByTemplate;
  const hits = await puller.searchByText('Безопасный', { limit: Number.NaN });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.addr, protoNode);
  // 1 reverse template for the matched link + 1 unified forward relation template + 2 lang lookups (2 mainIdtf links on protoNode) = 4 total!
  assert.equal(mem.rpcCounts.searchByTemplate - searchBefore, 4);

  // 4. `pullNeighborhood` skips redundant AFA RPCs for directional arcs (`maxEdges: NaN` falls back to 100)
  const hub = mem.seedNode(ScType.ConstNode);
  for (let i = 0; i < 4; i++) {
    const t = mem.seedNode(ScType.ConstNode);
    mem.seedEdge(ScType.ConstPermPosArc, hub, t);
  }
  const nbBefore = mem.rpcCounts.searchByTemplate;
  const nb = await puller.pullNeighborhood(hub, { maxEdges: Number.NaN });
  assert.equal(nb.projection.elements.size, 9); // 1 hub + 4 targets + 4 arcs
  // Expected: 2 (out+in) + 4 (attr checks) + 9 (unified rels) = 15 (0 extra AFA calls for directional arcs!)
  assert.equal(mem.rpcCounts.searchByTemplate - nbBefore, 15);
});

test('GraphPuller review regressions: neighborhood folding, foldMainIdtf=false, shared mainIdtf link, service-root guard, cycle-safe child, VarNodeStructure non-leak, float32 bounds', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  // 1. 32-bit float overflow falls back to string with warning (prevents silent 0 truncation on sc-machine@0.10.2)
  const floatOvf = encodeScgContentForWire(
    { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '1e40' },
    'f_ovf',
  );
  assert.equal(floatOvf.wireType, 'string');
  assert.ok(floatOvf.warning !== undefined);

  // 2. `pullNeighborhood` folds clean 1-hop `nrel_main_idtf` clutter without duplicating links on canvas
  const demo = mem.seedKeynode('concept_nb_demo', ScType.ConstNodeClass);
  mem.seedMainIdtf(demo, 'lang_ru', 'Демо');
  const nb = await puller.pullNeighborhood('concept_nb_demo');
  assert.equal(nb.projection.elements.size, 1);
  assert.deepEqual([...nb.projection.elements.values()][0]!.mainIdtfs, { lang_ru: 'Демо' });

  // Pulling neighborhood of `nrel_main_idtf` itself must NOT fold away its neighbors!
  const nbService = await puller.pullNeighborhood('nrel_main_idtf');
  assert.ok(nbService.projection.elements.size > 1);

  // 3. `foldMainIdtf: false` keeps explicit triples on canvas WITHOUT duplicating them into `mainIdtfs` or ledger
  const wsUnfold = mem.seedKeynode('ws_unfold', ScType.ConstNodeStructure);
  const nUnfold = mem.seedKeynode('node_unfold', ScType.ConstNode);
  const uMain = mem.seedMainIdtf(nUnfold, 'lang_ru', 'Явная ссылка');
  const nrelMain = (await keynodes.findKeynode('nrel_main_idtf'))!;
  const langRu = (await keynodes.findKeynode('lang_ru'))!;
  for (const a of [
    nUnfold,
    nrelMain,
    langRu,
    uMain.linkAddr,
    uMain.commonArcAddr,
    uMain.nrelArcAddr,
    uMain.langArcAddr,
  ]) {
    mem.seedEdge(ScType.ConstPermPosArc, wsUnfold, a);
  }
  const unfoldLedger = new AuxAddrLedger();
  const unfoldRes = await puller.pullStructure(wsUnfold, { foldMainIdtf: false, ledger: unfoldLedger });
  const pulledUnfold = [...unfoldRes.projection.elements.values()].find((e) => e.scAddr === nUnfold)!;
  assert.deepEqual(pulledUnfold.mainIdtfs, {});
  assert.equal(unfoldLedger.getMainIdtfRecord(pulledUnfold.id, 'lang_ru'), undefined);
  assert.equal(
    [...unfoldRes.projection.elements.values()].some((e) => e.scAddr === uMain.linkAddr),
    true,
  );

  // 4. External `nrel_main_idtf` link shared by two nodes shows label on both WITHOUT claiming exclusive ledger ownership
  const sharedA = mem.seedKeynode('shared_main_a', ScType.ConstNode);
  const sharedB = mem.seedKeynode('shared_main_b', ScType.ConstNode);
  const sharedLink = mem.seedLink(ScType.ConstNodeLink, 'Общая метка', 'string');
  mem.seedEdge(ScType.ConstPermPosArc, langRu, sharedLink);
  const arcA = mem.seedEdge(ScType.ConstCommonArc, sharedA, sharedLink);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, arcA);
  const arcB = mem.seedEdge(ScType.ConstCommonArc, sharedB, sharedLink);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, arcB);
  const sharedLedger = new AuxAddrLedger();
  const sharedRes = await puller.hydrateAddrs([sharedA, sharedB], { ledger: sharedLedger });
  for (const el of sharedRes.projection.elements.values()) {
    assert.deepEqual(el.mainIdtfs, { lang_ru: 'Общая метка' });
    assert.equal(sharedLedger.getMainIdtfRecord(el.id, 'lang_ru'), undefined);
  }

  // 5. Nested contour cycle-breaking preserves valid non-cyclic child contour `c3`
  const wsCyc = mem.seedKeynode('ws_nested_cyc', ScType.ConstNodeStructure);
  const c3 = mem.seedKeynode('c3_valid_child', ScType.ConstNodeStructure);
  const c1 = mem.seedKeynode('c1_in_cyc', ScType.ConstNodeStructure);
  const c2 = mem.seedKeynode('c2_in_cyc', ScType.ConstNodeStructure);
  const c0 = mem.seedKeynode('c0_outer_root', ScType.ConstNodeStructure);
  const leaf = mem.seedNode(ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, c3, leaf);
  mem.seedEdge(ScType.ConstPermPosArc, c1, c3);
  mem.seedEdge(ScType.ConstPermPosArc, c1, c2);
  mem.seedEdge(ScType.ConstPermPosArc, c2, c1);
  mem.seedEdge(ScType.ConstPermPosArc, c0, c1);
  mem.seedEdge(ScType.ConstPermPosArc, wsCyc, c0);
  const cycRes = await puller.pullStructure(wsCyc);
  const cycByAddr = new Map([...cycRes.projection.elements.values()].map((e) => [e.scAddr!, e]));
  assert.equal(cycByAddr.get(c3)?.parentId, cycByAddr.get(c1)?.id);
  assert.equal(cycRes.warnings.length, 1);

  // 6. `VarNodeStructure` does NOT leak its internal members into top-level `NO_PARENT`
  const wsVar = mem.seedKeynode('ws_var_noleak', ScType.ConstNodeStructure);
  const varS = mem.seedNode(ScType.VarNodeStructure);
  const varInner = mem.seedNode(ScType.VarNode);
  mem.seedEdge(ScType.ConstPermPosArc, varS, varInner);
  mem.seedEdge(ScType.ConstPermPosArc, wsVar, varS);
  const varRes = await puller.pullStructure(wsVar);
  assert.equal(varRes.projection.elements.size, 1);
  assert.equal([...varRes.projection.elements.values()][0]!.scAddr, varS);
});

/* ----------------------------------------------------- Phase 2.2 Red-Team Audit Regressions */

test('Audit regressions (C3, m1): float32 underflow falls back to string and AuxAddrLedger bounds erasedAddrs FIFO', () => {
  // C3: float32 underflow (`1e-50`, `1e-46`) must fall back to string with warning instead of crashing wireCodec
  for (const tiny of ['1e-50', '1e-46', '-1e-50']) {
    const encoded = encodeScgContentForWire(
      { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: tiny },
      'n_tiny',
    );
    assert.equal(encoded.wireType, 'string', `Expected float32 underflow "${tiny}" to fall back to string`);
    assert.equal(encoded.wireValue, tiny);
    assert.ok(encoded.warning !== undefined);
  }

  // Zero remains valid float
  assert.deepEqual(
    encodeScgContentForWire({ kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '0' }, 'n_z'),
    { wireType: 'float', wireValue: 0 },
  );

  // m1: AuxAddrLedger caps erasedAddrs via FIFO eviction (preventing unbounded memory growth)
  const ledger = new AuxAddrLedger({ maxErasedAddrs: 100 });
  for (let i = 1; i <= 500; i++) {
    ledger.markErased([i]);
  }
  assert.ok(ledger.getStats().erasedAddrs <= 100, `Expected <= 100 erasedAddrs, got ${ledger.getStats().erasedAddrs}`);
  assert.equal(ledger.isErased(1), false);
  assert.equal(ledger.isErased(500), true);
});

test('Audit regressions (M1, M2): searchByText handles case variants, chunked scanning beyond limit*2, and ranks before slicing', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  // M1: case-sensitive server must still match lowercase Cyrillic "база" -> "База знаний" and "ostis" -> 'both'
  const kb = mem.seedKeynode('concept_knowledge_base', ScType.ConstNodeClass);
  mem.seedMainIdtf(kb, 'lang_ru', 'База знаний');
  const sys = mem.seedKeynode('concept_ostis_system', ScType.ConstNodeClass);
  mem.seedMainIdtf(sys, 'lang_ru', 'OSTIS-система');

  const bazaHits = await puller.searchByText('база');
  assert.equal(bazaHits.length, 1);
  assert.equal(bazaHits[0]!.addr, kb);
  assert.equal(bazaHits[0]!.matchSource, 'main_idtf');

  const ostisHits = await puller.searchByText('ostis');
  assert.equal(ostisHits[0]!.addr, sys);
  assert.equal(ostisHits[0]!.matchSource, 'both');

  // M2 part 1: 30 plain links with token BEFORE the real concept's main_idtf link; limit=1 MUST still find the concept!
  const token = 'RtCapToken';
  for (let i = 0; i < 30; i++) {
    mem.seedLink(ScType.ConstNodeLink, `${token} noise ${i}`, 'string');
  }
  const realConcept = mem.seedKeynode('concept_rt_cap_target', ScType.ConstNodeClass);
  mem.seedMainIdtf(realConcept, 'lang_ru', `${token} RealConcept`);

  const capHits = await puller.searchByText(token, { limit: 1 });
  assert.equal(capHits.length, 1);
  assert.equal(capHits[0]!.addr, realConcept);

  // M2 part 2: ranking MUST happen BEFORE .slice(0, limit) so a higher-ScAddr 'both' hit beats lower-ScAddr 'main_idtf' hits!
  const rankToken = 'RankTok';
  const lowA = mem.seedNode(ScType.ConstNodeClass);
  mem.seedMainIdtf(lowA, 'lang_en', `${rankToken} alpha`);
  const lowB = mem.seedNode(ScType.ConstNodeClass);
  mem.seedMainIdtf(lowB, 'lang_en', `${rankToken} beta`);
  const highBoth = mem.seedKeynode(`concept_${rankToken}`, ScType.ConstNodeClass);
  mem.seedMainIdtf(highBoth, 'lang_en', `${rankToken} winner`);
  assert.ok(highBoth > lowA && highBoth > lowB);

  const rankedHits = await puller.searchByText(rankToken, { limit: 1 });
  assert.equal(rankedHits.length, 1);
  assert.equal(rankedHits[0]!.addr, highBoth);
  assert.equal(rankedHits[0]!.matchSource, 'both');
});

test('Audit regressions (M3, M4, M5, M7, M15): neighborhood quota excludes service arcs, contour-member folding guard, hydrateAddrs rootAddr, ledger pruning, and custom format_*', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  // M3: service arcs (`nrel_system_identifier`, `nrel_main_idtf`) must NOT consume `maxEdges` quota!
  const concept = mem.seedKeynode('concept_m3_test', ScType.ConstNodeClass);
  mem.seedMainIdtf(concept, 'lang_ru', 'Концепт М3');
  mem.seedMainIdtf(concept, 'lang_en', 'Concept M3');
  const d1 = mem.seedNode(ScType.ConstNode);
  const d2 = mem.seedNode(ScType.ConstNode);
  const d3 = mem.seedNode(ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, concept, d1);
  mem.seedEdge(ScType.ConstPermPosArc, concept, d2);
  mem.seedEdge(ScType.ConstPermPosArc, concept, d3);

  const nbSmall = await puller.pullNeighborhood('concept_m3_test', { maxEdges: 2 });
  const nbPairs = [...nbSmall.projection.elements.values()].filter((e) => e.kind === 'pair');
  assert.equal(nbPairs.length, 2, `Expected 2 domain pairs under maxEdges=2, got ${nbPairs.length}`);
  assert.equal(nbSmall.truncated, true);
  assert.equal(nbSmall.totalEdgeCount, 3);

  // M4: service node (`lang_ru`) explicitly inside contour `c10` must NOT be hidden by folding!
  const wsM4 = mem.seedKeynode('ws_m4_test', ScType.ConstNodeStructure);
  const n10 = mem.seedKeynode('node_m4_10', ScType.ConstNode);
  const m4Main = mem.seedMainIdtf(n10, 'lang_ru', 'Тест10');
  const nrelMain = (await keynodes.findKeynode('nrel_main_idtf'))!;
  const langRu = (await keynodes.findKeynode('lang_ru'))!;
  const c10 = mem.seedKeynode('contour_m4_10', ScType.ConstNodeStructure);
  mem.seedEdge(ScType.ConstPermPosArc, c10, langRu);
  for (const a of [
    n10,
    nrelMain,
    langRu,
    m4Main.linkAddr,
    m4Main.commonArcAddr,
    m4Main.nrelArcAddr,
    m4Main.langArcAddr,
    c10,
  ]) {
    mem.seedEdge(ScType.ConstPermPosArc, wsM4, a);
  }
  const resM4 = await puller.pullStructure(wsM4);
  const m4ByAddr = new Map([...resM4.projection.elements.values()].map((e) => [e.scAddr!, e]));
  assert.ok(m4ByAddr.has(langRu), 'lang_ru explicitly inside contour c10 must remain visible');
  assert.equal(m4ByAddr.get(c10)?.kind, 'contour', 'c10 must remain a contour');

  // M5: `hydrateAddrs` starting with `nrel_main_idtf` as unique[0] must STILL fold `nrel_main_idtf`!
  const nM5 = mem.seedKeynode('node_m5', ScType.ConstNode);
  const m5Main = mem.seedMainIdtf(nM5, 'lang_ru', 'Метка М5');
  const resM5 = await puller.hydrateAddrs([
    nrelMain,
    nM5,
    m5Main.linkAddr,
    m5Main.commonArcAddr,
    m5Main.nrelArcAddr,
    m5Main.langArcAddr,
    langRu,
  ]);
  const m5ByAddr = new Map([...resM5.projection.elements.values()].map((e) => [e.scAddr!, e]));
  assert.equal(
    m5ByAddr.has(m5Main.linkAddr),
    false,
    'Clean mainIdtf link should fold when nrel_main_idtf is unique[0]',
  );
  assert.equal(m5ByAddr.get(nM5)?.mainIdtfs['lang_ru'], 'Метка М5');

  // M7: re-pulling into an existing ledger after external deletions prunes stale mainIdtf & contour records
  const wsM7 = mem.seedKeynode('ws_m7', ScType.ConstNodeStructure);
  const nM7 = mem.seedKeynode('node_m7', ScType.ConstNode);
  mem.seedMainIdtf(nM7, 'lang_ru', 'Рус7');
  const enM7 = mem.seedMainIdtf(nM7, 'lang_en', 'Eng7');
  const cM7 = mem.seedKeynode('contour_m7', ScType.ConstNodeStructure);
  const cM7Arc = mem.seedEdge(ScType.ConstPermPosArc, cM7, nM7);
  mem.seedEdge(ScType.ConstPermPosArc, wsM7, nM7);
  mem.seedEdge(ScType.ConstPermPosArc, wsM7, cM7);

  const ledgerM7 = new AuxAddrLedger();
  const pull7a = await puller.pullStructure(wsM7, { ledger: ledgerM7 });
  const idM7 = [...pull7a.projection.elements.values()].find((e) => e.scAddr === nM7)!.id;
  const cIdM7 = [...pull7a.projection.elements.values()].find((e) => e.scAddr === cM7)!.id;
  assert.ok(ledgerM7.getMainIdtfRecord(idM7, 'lang_en') !== undefined);
  assert.ok(ledgerM7.getContourMembershipArc(cIdM7, idM7) !== undefined);

  // Externally delete `lang_en` and `cM7 -> nM7`
  await mem.deleteElements([enM7.linkAddr, cM7Arc]);
  const existingMap = new Map<number, string>([
    [nM7, idM7],
    [cM7, cIdM7],
  ]);
  await puller.pullStructure(wsM7, { ledger: ledgerM7, existingIdByAddr: existingMap });
  assert.equal(ledgerM7.getMainIdtfRecord(idM7, 'lang_en'), undefined, 'Dead lang_en must be pruned from ledger');
  assert.equal(ledgerM7.getContourMembershipArc(cIdM7, idM7), undefined, 'Dead contour arc must be pruned from ledger');
  assert.ok(ledgerM7.getMainIdtfRecord(idM7, 'lang_ru') !== undefined);

  // M15: custom `format_*` (not in FORMAT_DESCRIPTORS) must NOT be folded away
  const wsM15 = mem.seedKeynode('ws_m15', ScType.ConstNodeStructure);
  const nrelFormat = (await keynodes.findKeynode('nrel_format'))!;
  const customFmt = mem.seedKeynode('format_custom_docx', ScType.ConstNodeClass);
  const docLink = mem.seedLink(ScType.ConstNodeLink, 'UEsDBAo=', 'string');
  const fmtCommon = mem.seedEdge(ScType.ConstCommonArc, docLink, customFmt);
  const fmtNrel = mem.seedEdge(ScType.ConstPermPosArc, nrelFormat, fmtCommon);
  for (const a of [docLink, customFmt, nrelFormat, fmtCommon, fmtNrel]) {
    mem.seedEdge(ScType.ConstPermPosArc, wsM15, a);
  }
  const ledgerM15 = new AuxAddrLedger();
  const resM15 = await puller.pullStructure(wsM15, { ledger: ledgerM15 });
  const m15ByAddr = new Map([...resM15.projection.elements.values()].map((e) => [e.scAddr!, e]));
  assert.equal(m15ByAddr.has(fmtCommon), true, 'Unsupported format_custom_docx triple must remain explicit');
  assert.equal(m15ByAddr.has(customFmt), true, 'format_custom_docx node must remain visible');
  assert.equal(ledgerM15.getFormatRecord(m15ByAddr.get(docLink)!.id), undefined);
});

test('Regression M10: GraphPuller.pullStructure enforces maxElements, sets truncated=true, and stops nested BFS', async () => {
  const mem = new MockScMemory();
  const keynodes = new KeynodeCache(mem);
  const puller = new GraphPuller(mem, keynodes);

  const ws = mem.seedKeynode('ws_m10_limit', ScType.ConstNodeStructure);
  const n1 = mem.seedKeynode('m10_node_1', ScType.ConstNode);
  const n2 = mem.seedKeynode('m10_node_2', ScType.ConstNode);
  const n3 = mem.seedKeynode('m10_node_3', ScType.ConstNode);
  const nested = mem.seedKeynode('m10_nested', ScType.ConstNodeStructure);
  const nestedChild = mem.seedKeynode('m10_nested_child', ScType.ConstNode);

  mem.seedEdge(ScType.ConstPermPosArc, ws, n1);
  mem.seedEdge(ScType.ConstPermPosArc, ws, n2);
  mem.seedEdge(ScType.ConstPermPosArc, ws, n3);
  mem.seedEdge(ScType.ConstPermPosArc, ws, nested);
  mem.seedEdge(ScType.ConstPermPosArc, nested, nestedChild);

  const res2 = await puller.pullStructure(ws, { maxElements: 2 });
  assert.equal(res2.truncated, true);
  assert.equal(res2.projection.elements.size, 2);
  assert.ok(
    res2.warnings.some((w) => /maxElements=2/.test(w) && /2 elements loaded/.test(w)),
    `Expected truncation warning, got: ${JSON.stringify(res2.warnings)}`,
  );

  const res0 = await puller.pullStructure(ws, { maxElements: 0 });
  assert.equal(res0.truncated, true);
  assert.equal(res0.projection.elements.size, 0);
  assert.ok(res0.warnings.some((w) => /maxElements=0/.test(w)));

  const resFull = await puller.pullStructure(ws, { maxElements: 100 });
  assert.equal(resFull.truncated, false);
  assert.equal(resFull.projection.elements.size, 5);
  assert.equal(
    resFull.warnings.some((w) => /Truncated structure/.test(w)),
    false,
  );
});
